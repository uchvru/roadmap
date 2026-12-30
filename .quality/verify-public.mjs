#!/usr/bin/env node

/**
 * Проверка публичной статической сборки Roadmap без сторонних зависимостей.
 * Скрипт намеренно использует только стандартную библиотеку Node.js, чтобы
 * одинаково работать локально и в GitHub Actions.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import {publicUpdatePath,verifyUpdateAsset,historicalUpdateAssets,verifyHistoricalUpdateAsset} from './verify-update-asset.mjs';

const args=process.argv.slice(2);
const usage='Usage: node .quality/verify-public.mjs [root] [--local | --inventory-for=X.Y]\n--help, -h: справка без проверки файлов.';
if(args.includes('--help')||args.includes('-h')){console.log(usage);process.exit(0);}
const inventories=args.filter(arg=>/^--inventory-for=(?:0|[1-9]\d*)\.[0-9]$/.test(arg));
if(args.some(arg=>arg.startsWith('-')&&arg!=='--local'&&!inventories.includes(arg))
  ||args.filter(arg=>!arg.startsWith('-')).length>1
  ||args.filter(arg=>arg==='--local').length+inventories.length>1){console.error(usage);process.exit(2);}
const localOnly=args.includes('--local');
const inventoryVersion=inventories[0]?.split('=')[1];
const root = resolve(args.find(arg=>!arg.startsWith('--')) || process.cwd());
if(localOnly)console.log('LOCAL ONLY: release readiness and update/app equivalence are not certified.');
const failures = [];
const passes = [];

function fail(message) {
  failures.push(message);
}

function pass(message) {
  passes.push(message);
}

function assert(condition, message) {
  if (condition) pass(message);
  else fail(message);
}

function file(path) {
  return join(root, path);
}

function read(path) {
  return readFileSync(file(path));
}

function text(path) {
  return read(path).toString('utf8');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function walk(dir = root) {
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (dir === root && entry.name === '.git') continue;
    const absolute = join(dir, entry.name);
    if (entry.isDirectory()) result.push(...walk(absolute));
    else result.push(relative(root, absolute).replaceAll('\\', '/'));
  }
  return result;
}

function webpSize(buffer) {
  if (buffer.length < 30 || buffer.subarray(0, 4).toString('ascii') !== 'RIFF' || buffer.subarray(8, 12).toString('ascii') !== 'WEBP') return null;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const kind = buffer.subarray(offset, offset + 4).toString('ascii');
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (kind === 'VP8X' && size >= 10) return {
      width: 1 + buffer[body + 4] + (buffer[body + 5] << 8) + (buffer[body + 6] << 16),
      height: 1 + buffer[body + 7] + (buffer[body + 8] << 8) + (buffer[body + 9] << 16),
    };
    if (kind === 'VP8 ' && size >= 10 && buffer.subarray(body + 3, body + 6).toString('hex') === '9d012a') {
      return { width: buffer.readUInt16LE(body + 6) & 0x3fff, height: buffer.readUInt16LE(body + 8) & 0x3fff };
    }
    if (kind === 'VP8L' && size >= 5 && buffer[body] === 0x2f) {
      const bits = buffer.readUInt32LE(body + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

function jpegSize(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 8 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2 || offset + length + 2 > buffer.length) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += length + 2;
  }
  return null;
}

function parseJson(path) {
  try {
    return JSON.parse(text(path));
  } catch (error) {
    fail(`${path}: некорректный JSON (${error.message})`);
    return null;
  }
}

function verifyFilmCatalogFrames(mediaManifest) {
  const [major, minor] = typeof mediaManifest.version === 'string' ? mediaManifest.version.split('.').map(Number) : [];
  // Older published manifests retain the eight inputs recorded at render time.
  const compact = major > 18 || (major === 18 && minor >= 8);
  if (compact) assert(mediaManifest.renderMode !== undefined, 'У нового ролика есть сведения о рендере');
  if (mediaManifest.renderMode === undefined) return;
  const required = compact
    ? ['f01_light.webp','f05_light.webp','f15_light.webp','f45_light.webp','f46_light.webp','f47_light.webp']
    : ['f01_light.webp','f04_light.webp','f05_light.webp','f15_light.webp','f44_light.webp','f45_light.webp','f46_light.webp','f47_light.webp'];
  if (compact) {
    const frames = Object.keys(mediaManifest.sources || {}).filter(name => name.startsWith('public/')).sort();
    assert(JSON.stringify(frames) === JSON.stringify(required.map(name => 'public/' + name)),
      'В манифесте ролика перечислены только кадры сцен');
  }
  for (const name of required) {
    const frame = 'catalog-img/' + name;
    assert(existsSync(file(frame)) && mediaManifest.sources?.['public/' + name] === sha256(read(frame)),
      'Ролик использует точный кадр ' + name);
  }
}

const allFiles = walk();

// Only the isolated local stage supplies a previously verified digest.
// Check the actual tree again after the builder has written its outputs.
// Release and CI always validate both sections in full.
function unchangedLocalSection(section) {
  if (!localOnly || !process.env.ROADMAP_QA_LOCAL_SECTIONS) return false;
  try {
    const expected = JSON.parse(process.env.ROADMAP_QA_LOCAL_SECTIONS)[section];
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) return false;
    const page = section === 'catalog' ? 'catalog.html' : 'index.html';
    const paths = allFiles.filter(path => path === page || path === '.quality/verify-public.mjs'
      || path.startsWith('catalog-img/') || (section === 'media' && path.startsWith('media/'))).sort();
    const rows = paths.map(path => [path, sha256(read(path))]);
    if (sha256(JSON.stringify(rows)) !== expected) return false;
    console.log('Сверены файлы и SHA-256 раздела ' + section + ' после сборки.');
    return true;
  } catch {
    return false;
  }
}

// Pages publishes tracked files recursively. Keep its inventory closed so that
// renamed exports and access notes cannot bypass filename or content heuristics.
const privateNames = ['roadmap-mpv0.html', 'roadmap-online.html', 'roadmap-online-r.html', 'roadmap-online-n.html'];
const build20 = 'updates/roadmap-v20.0-build-20261231.roadmap-update';
const build20Hash = 'b38dae8b32ce0272a63f8ebb8606de03de1bc5f173a53d23f22cb9715c6ae79d';
const localizedManifest = 'media/localized-manifest.json';
const translatedFiles = ['media/roadmap-flight.mp4','media/roadmap-flight-poster.jpg',
  'media/roadmap-story.mp4','media/roadmap-story-poster.jpg'];
for (const lang of ['en','fr']) {
  for (const movie of ['tutorial','demo','flight','story']) {
    translatedFiles.push('media/roadmap-'+movie+'-'+lang+'.mp4','media/roadmap-'+movie+'-poster-'+lang+'.jpg');
  }
  for(let n=1;n<=47;n++){
    if([21,22,24,40].includes(n))continue;
    for(const theme of ['light','dark'])translatedFiles.push('catalog-img/'+lang+'/f'+String(n).padStart(2,'0')+'_'+theme+'.webp');
  }
}
const allowedFiles = new Set([
  localizedManifest, ...translatedFiles,
  build20, 'media/roadmap-tutorial.mp4', 'media/roadmap-tutorial-poster.jpg', 'media/tutorial-manifest.json',
  '.gitignore', '.githooks/pre-commit', '.quality/README.md', '.quality/verify-public.mjs', '.quality/verify-update-asset.mjs', '.quality/verify-sync.mjs', '.quality/bump-version.py',
  '.github/workflows/README.md', '.github/workflows/quality.yml', '.github/workflows/release.yml',
  'index.html', 'app.html', 'catalog.html', 'release.json', 'README.md', 'RELEASE_NOTES.md', 'LICENSE', 'avatar.jpg', 'robots.txt',
  'Инструкция_Roadmap.md', 'Локер-роадмапов.html', 'schemas/roadmap-data.schema.json',
  'media/media-manifest.json', 'media/roadmap-demo.mp4', 'media/roadmap-demo-poster.jpg',
  'catalog-img/media-manifest.json', 'private/index.html', 'private/roadmap-package-manifest.json',
  ...privateNames.map(name => `private/${name}`),
]);
for (let feature = 1; feature <= 47; feature += 1) {
  if (feature === 24) continue;
  for (const theme of ['light', 'dark']) allowedFiles.add(`catalog-img/f${String(feature).padStart(2, '0')}_${theme}.webp`);
}
if(inventoryVersion){
  // This early mode checks names and entry types only. It is never a PASS for
  // media, signatures, privacy content or release readiness.
  const futureUpdate=publicUpdatePath(inventoryVersion);
  if(futureUpdate)allowedFiles.add(futureUpdate);
  // A pre-build tree may still contain the last published signed asset.
  for(const path of Object.keys(historicalUpdateAssets))allowedFiles.add(path);
  for(const path of allFiles){
    if(!allowedFiles.has(path))fail('Файл вне публичного состава: '+JSON.stringify(path));
    if(!lstatSync(file(path)).isFile())fail('Публичный путь не является обычным файлом: '+JSON.stringify(path));
  }
  console.log(JSON.stringify({ok:failures.length===0,inventoryOnly:true,files:allFiles.length,errors:failures}));
  process.exit(failures.length===0?0:1);
}

// A freshly published update is not yet in the historical list. Only in
// local mode, verify its exact release pin and signature against the archived
// clean app. Never use the modified working copy as the source of the pin.
function verifyLocalPublication(version,path,asset) {
  const service=resolve(realpathSync(root),'..','_Служебное');
  const read=name=>{
    const file=join(service,name);
    if(realpathSync(file)!==file||!lstatSync(file).isFile())throw Error('Unsafe publication input');
    return readFileSync(file,'utf8');
  };
  const registry=JSON.parse(read('retention-policy.json'));
  const proof=registry.publicationEvidence?.[version];
  const match=typeof proof==='string'&&proof.match(/^(reports\/review-\d{4}-\d{2}-\d{2}-v(\d+\.\d+)(?:-r\d+)?)\/(?:PUBLICATION|COMPLETION_AUDIT)\.md$/);
  if(!match||match[2]!==version||!registry.publishedVersions?.includes(version)||!read(proof).trim())
    throw Error('Missing publication record');
  const report=JSON.parse(read(match[1]+'/final-validation.json'));
  const archive='v'+version+'/';
  const projection=JSON.parse(read(archive+'validation.json'));
  const clean=read(archive+'roadmap.html');
  const pin=projection.publicSha256?.signedUpdate;
  if(![report,projection].every(item=>item.version===version&&item.completed===true&&item.passed===true&&item.status==='passed')
     ||projection.schema!=='roadmap-public-validation/v1'||sha256(clean)!==report.sourceSha256
     ||report.artifacts.find(a=>a.target==='public/'+path)?.sha256!==pin||sha256(asset)!==pin
     ||verifyUpdateAsset(asset,clean).version!==version)throw Error('Published update does not match release evidence');
}

const publicRelease = parseJson('release.json');
const isBuild20 = publicRelease?.version==='20.0';
try {
  const updatePath=isBuild20 ? build20 : publicUpdatePath(publicRelease?.version);
  if(isBuild20 || allFiles.includes(build20)){
    if(!lstatSync(file(build20)).isFile() || sha256(read(build20))!==build20Hash)throw Error('Changed 20.0 build');
    if(!allFiles.includes(publicUpdatePath('20.0')))throw Error('Missing original 20.0 update');
    if(!isBuild20 || localOnly){
      const asset=text(build20);
      if(verifyUpdateAsset(asset,JSON.parse(JSON.parse(asset).payload).template).version!=='20.0')throw Error('Invalid 20.0 build');
    }
  }
  if(updatePath){
    allowedFiles.add(updatePath);
    if(localOnly){
      if(Object.hasOwn(historicalUpdateAssets,updatePath))verifyHistoricalUpdateAsset(updatePath,text(updatePath));
      else if(!isBuild20)verifyLocalPublication(publicRelease.version,updatePath,text(updatePath));
      pass('Локальный режим: опубликованный пакет неизменен, подпись проверена; новый код еще не упакован');
    }else{
      verifyUpdateAsset(text(updatePath),text('app.html'));
      pass('Подписанное обновление совпадает с чистым кодом app.html; личных данных в пакете нет');
    }
  }
} catch(error) { fail('Публичное обновление отсутствует или не прошло проверку: '+error.message); }
for(const path of Object.keys(historicalUpdateAssets)){
  if(!allFiles.includes(path)||(!isBuild20 && path===`updates/roadmap-v${publicRelease?.version}.roadmap-update`))continue;
  try{
    if(!lstatSync(file(path)).isFile())throw Error('Historical update is not a regular file');
    verifyHistoricalUpdateAsset(path,text(path));allowedFiles.add(path);
    pass('Прежний публичный пакет сохранен без изменения, подпись проверена: '+path);
  }catch(error){fail('Прежний публичный пакет не прошел проверку: '+error.message);}
}
const unexpectedFiles = allFiles.filter(path => !allowedFiles.has(path));
assert(publicRelease && Object.keys(publicRelease).length === 1
  && typeof publicRelease.version === 'string'
  && /^\d+\.\d+(?:\.\d+)?$/.test(publicRelease.version)
  && text('app.html').includes("const APP_VERSION = '" + publicRelease.version + "'"),
  'release.json содержит только актуальный публичный номер версии');
assert(unexpectedFiles.length === 0, unexpectedFiles.length
  ? `Файлы вне разрешенного состава публичного сайта: ${unexpectedFiles.join(', ')}`
  : 'Все файлы входят в разрешенный состав публичного сайта');
const nonRegularFiles = allFiles.filter(path => !lstatSync(file(path)).isFile());
assert(nonRegularFiles.length === 0, nonRegularFiles.length
  ? `Публичный сайт не допускает ссылки или специальные файлы: ${nonRegularFiles.join(', ')}`
  : 'Публичный сайт содержит только обычные файлы');

// 1. Минимальная целостность сайта.
for (const required of [
  'index.html',
  'app.html',
  'catalog.html',
  'README.md',
  'LICENSE',
  'schemas/roadmap-data.schema.json',
  'media/media-manifest.json',
  'catalog-img/media-manifest.json',
]) {
  assert(existsSync(file(required)) && statSync(file(required)).isFile(), `Есть обязательный файл ${required}`);
}

for (const htmlPath of ['index.html', 'app.html', 'catalog.html', 'private/index.html']) {
  if (!existsSync(file(htmlPath))) continue;
  const html = text(htmlPath);
  assert(/<!doctype html>/i.test(html), `${htmlPath}: указан HTML doctype`);
  assert(/<html[^>]+lang\s*=\s*["']?ru/i.test(html), `${htmlPath}: указан русский язык документа`);
  assert(/<meta[^>]+charset\s*=\s*["']?utf-8/i.test(html), `${htmlPath}: указан UTF-8`);
  assert(/<meta[^>]+name\s*=\s*["']?viewport/i.test(html), `${htmlPath}: задан viewport`);
  assert(/<title>[^<]+<\/title>/i.test(html), `${htmlPath}: есть непустой title`);
}

// Номер публичного релиза должен быть атомарным: приложение, лендинг, каталог,
// README и оба медиа-манифеста нельзя публиковать в разных версиях.
const appSource = text('app.html');
const appVersion = appSource.match(/const APP_VERSION = '([^']+)'/)?.[1] || '';
const appReleaseDate = appSource.match(/const APP_VERSION_DATE = '(\d{2})\.(\d{2})\.(\d{4})'/);
const releaseIsoDate = appReleaseDate ? `${appReleaseDate[3]}-${appReleaseDate[2]}-${appReleaseDate[1]}` : '';
assert(Boolean(appVersion), 'app.html: найден номер текущей версии');
assert(Boolean(releaseIsoDate), 'app.html: найдена дата текущей версии');
if (appVersion) {
  for (const path of ['index.html', 'catalog.html', 'README.md']) {
    assert(text(path).includes(`v${appVersion}`), `${path}: указана версия v${appVersion}`);
  }
  for (const path of ['media/media-manifest.json', 'catalog-img/media-manifest.json']) {
    const manifest = parseJson(path);
    if (!manifest) continue;
    assert(manifest.version === appVersion, `${path}: версия совпадает с приложением`);
    if (releaseIsoDate) assert(manifest.generatedAt === releaseIsoDate, `${path}: дата совпадает с релизом`);
  }
}

// 2. Privacy gate: рабочий JSON нельзя публиковать, private-контейнеры должны
// быть зашифрованы, а индекс закрытого раздела — закрыт от индексации.
const forbiddenData = allFiles.filter((path) => {
  if (path.startsWith('schemas/')) return false;
  return /^roadmap-data(?:[-_.].*)?\.json$/i.test(basename(path));
});
assert(forbiddenData.length === 0, forbiddenData.length
  ? `Найдены запрещённые рабочие JSON: ${forbiddenData.join(', ')}`
  : 'Рабочий roadmap-data*.json отсутствует в публичной сборке');

const accessNotes = allFiles.filter(path => /^roadmap-access-.*\.txt$/i.test(basename(path)));
assert(accessNotes.length === 0, accessNotes.length
  ? `TXT со ссылками и паролями нельзя публиковать: ${accessNotes.join(', ')}`
  : 'Локальные TXT с паролями отсутствуют в публичной сборке');

const openTextExtensions = new Set(['.html', '.md', '.json', '.txt', '.js', '.mjs', '.yml', '.yaml', '.xml', '.css', '.csv']);
const openTextFiles = allFiles.filter((path) =>
  !path.startsWith('private/')
  && !path.startsWith('.quality/')
  && openTextExtensions.has(extname(path).toLowerCase()));
const workingMarkers = [
  { label: 'RHEAD-', pattern: /RHEAD-/i },
  { label: 'WEBADM-', pattern: /WEBADM-/i },
  { label: 'rambler-co.ru', pattern: /rambler-co\.ru/i },
];
for (const marker of workingMarkers) {
  const exposed = openTextFiles.filter((path) => marker.pattern.test(text(path)));
  assert(exposed.length === 0, exposed.length
    ? `Рабочий маркер ${marker.label} найден в открытых файлах: ${exposed.join(', ')}`
    : `Рабочий маркер ${marker.label} отсутствует в открытых файлах`);
}

const legacyFeatureLinks = openTextFiles.filter((path) => /(?:^|["'(\/])features\.png(?:["')?#\s]|$)/i.test(text(path)));
assert(!existsSync(file('features.png')), 'Устаревший файл features.png отсутствует');
assert(legacyFeatureLinks.length === 0, legacyFeatureLinks.length
  ? `Ссылки на features.png найдены: ${legacyFeatureLinks.join(', ')}`
  : 'Ссылки на features.png отсутствуют в открытых файлах');

const privateHtml = allFiles.filter((path) => path.startsWith('private/') && extname(path).toLowerCase() === '.html');
assert(privateHtml.includes('private/index.html'), 'В закрытом разделе есть индекс');
assert(JSON.stringify(privateHtml.filter(path => path !== 'private/index.html').map(path => path.slice('private/'.length)).sort()) === JSON.stringify([...privateNames].sort()), 'В папке private находятся ровно четыре контейнера с разрешенными именами');
for (const path of privateHtml) {
  const html = text(path);
  assert(/noindex[^"'>]*(?:nofollow|noarchive)|noindex,nofollow,noarchive/i.test(html), `${path}: запрещена индексация`);
  if (path === 'private/index.html') continue;
  const encodedPayload = html.match(/<script type="application\/json" id="locker-payload">([^<]+)<\/script>/)
    || html.match(/var\s+DATA\s*=\s*(\{"salt"\s*:[^;]+\});/);
  let payload;
  try { payload = JSON.parse(encodedPayload?.[1] || 'null'); } catch { payload = null; }
  const base64Bytes = value => typeof value === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(value)
    && Buffer.from(value, 'base64').toString('base64') === value ? Buffer.from(value, 'base64').length : -1;
  const encrypted = payload && base64Bytes(payload.salt) === 16 && base64Bytes(payload.iv) === 12
    && Number.isSafeInteger(payload.iterations) && payload.iterations >= 200000
    && base64Bytes(payload.ct) >= 16
    && /crypto\.subtle\.decrypt/.test(html)
    && /AES-GCM/.test(html);
  assert(encrypted, `${path}: содержимое упаковано в AES-GCM-контейнер`);
}

// A manifest is optional for legacy encrypted sets, but authoritative once present.
// A partially replaced set must not inherit a previous generation's ready marker.
const privateManifestPath = 'private/roadmap-package-manifest.json';
if (existsSync(file(privateManifestPath))) {
  const manifest = parseJson(privateManifestPath);
  const manifestObject = Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest));
  assert(manifestObject, `${privateManifestPath}: манифест является JSON-объектом`);
  if (manifestObject) {
    const expectedNames = [...privateNames].sort();
    assert(JSON.stringify(Object.keys(manifest).sort()) === JSON.stringify(['createdAt', 'files', 'generationId', 'ready', 'schema']), `${privateManifestPath}: только служебные поля манифеста, без дополнительных данных`);
    assert(manifest.schema === 'roadmap-private-package/v1', `${privateManifestPath}: поддерживаемая схема пакета`);
    assert(manifest.ready === true, `${privateManifestPath}: пакет полностью записан, ready=true`);
    const generation = typeof manifest.generationId === 'string' ? manifest.generationId : '';
    assert(/^(?:[A-Za-z0-9_-]{22}|[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(generation), `${privateManifestPath}: корректный идентификатор поколения`);
    let validDate = false;
    try { validDate = typeof manifest.createdAt === 'string' && new Date(manifest.createdAt).toISOString() === manifest.createdAt; } catch {}
    assert(validDate, `${privateManifestPath}: корректная дата создания`);
    const entries = Array.isArray(manifest.files) ? manifest.files : [];
    const declaredNames = entries.map(entry => entry && typeof entry.name === 'string' ? entry.name : '').sort();
    assert(JSON.stringify(declaredNames) === JSON.stringify(expectedNames), `${privateManifestPath}: объявлены ровно четыре файла без дублей и чужих путей`);
    for (const name of expectedNames) {
      const entry = entries.find(item => item && item.name === name);
      if (!entry) continue;
      const path = `private/${name}`;
      assert(JSON.stringify(Object.keys(entry).sort()) === JSON.stringify(['bytes', 'name', 'sha256']), `${path}: запись манифеста содержит только имя, размер и SHA-256`);
      const validBytes = Number.isSafeInteger(entry.bytes) && entry.bytes > 0;
      const validHash = typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256);
      assert(validBytes, `${path}: в манифесте задан целый размер файла`);
      assert(validHash, `${path}: в манифесте задан SHA-256`);
      const exists = existsSync(file(path)) && statSync(file(path)).isFile();
      assert(exists, `${path}: файл из приватного манифеста существует`);
      if (!exists) continue;
      try {
        const buffer = read(path);
        assert(validBytes && buffer.length === entry.bytes, `${path}: размер совпадает с приватным манифестом`);
        assert(validHash && sha256(buffer) === entry.sha256, `${path}: SHA-256 совпадает с приватным манифестом`);
      } catch (error) { fail(`${path}: не удалось прочитать контейнер (${error.message})`); }
    }
  }
} else {
  pass('Приватный манифест отсутствует: допускается старый набор зашифрованных контейнеров');
}

// 3. Демо-видео и постер должны совпадать с манифестом и использоваться лендингом.
const mediaManifest = parseJson('media/media-manifest.json');
const tutorialFiles = ['media/roadmap-tutorial.mp4','media/roadmap-tutorial-poster.jpg','media/tutorial-manifest.json'];
const hasTutorial = isBuild20 || tutorialFiles.some(path=>allFiles.includes(path));
const hasMediaSet = hasTutorial || allFiles.includes(localizedManifest) || translatedFiles.some(p=>allFiles.includes(p));
// CI runs plain Node. The finalizer probes the tracks with FFmpeg, then CI
// binds those measurements to the exact MP4 bytes served by Pages.
function validSoundFilm(data,record,seconds,width,height) {
  const track=record?.audioTrack;
  return data.subarray(4,8).toString('ascii')==='ftyp' && data.includes('avc1') && data.includes('mp4a') &&
    record?.width===width && record.height===height && record.fps===30 &&
    (record.durationSeconds??record.duration)===seconds && record.frames===30*seconds &&
    record.audio===true && track?.codec==='aac' && track.channels>0 &&
    Math.abs(track.durationSeconds-seconds)<0.04 && /^[a-f0-9]{64}$/.test(track.sha256) &&
    /^[a-f0-9]{64}$/.test(record.videoStreamSha256) && /^[a-f0-9]{64}$/.test(record.sourceVideoSha256) &&
    record.sha256!==record.sourceVideoSha256 &&
    (seconds!==84 || Array.isArray(record.chapters) && record.chapters.length===7 &&
      [0,4,28,42,52,62,76].every((start,i)=>record.chapters[i]?.[0]===start && record.chapters[i]?.[1]?.length>0));
}
if(hasTutorial && !unchangedLocalSection('media')){
  const [video,poster,manifest]=tutorialFiles;
  const tutorial=parseJson(manifest);
  const landing=text('index.html');
  assert(tutorial?.version==='20.0' && tutorial?.build==='20261231' &&
    tutorial?.sourceSha256==='ab1157b97a266f945d3a23d9ff386070bd906d875f699143c3ec1d7a12b9a076',
    'Урок записан на проверенной сборке Roadmap 20.0');
  for(const [path,item] of [[video,tutorial?.video],[poster,tutorial?.poster]]){
    assert(existsSync(file(path)) && 'media/'+item?.file===path && item.bytes===statSync(file(path)).size &&
      item.sha256===sha256(read(path)) && item.width===1920 && item.height===1080, 'Урок и обложка совпадают с манифестом · '+path);
  }
  const dimensions=existsSync(file(poster)) && jpegSize(read(poster));
  assert(existsSync(file(video)) && validSoundFilm(read(video),tutorial?.video,84,1920,1080) &&
    tutorial.video.sourceVideoSha256==='0df623d927169d801cdc9f8f5740958dc1886dbc508067c68b318913fe001f2e' &&
    tutorial.video.videoStreamSha256==='362398e8f57698f22c55299d9cc7552f57522e3a1e34fc2fd56b7c0e756aaded',
    'Звуковая дорожка урока добавлена с сохранением исходного видеопотока');
  assert(dimensions?.width===1920 && dimensions?.height===1080 && tutorial?.video?.duration===84 &&
    tutorial.video.fps===30,'Урок длится 84 секунды, обложка 1920×1080');
  assert(landing.match(/<video\b[^>]*id="demo-video"[^>]*>\s*<source src="([^"]+)"/)?.[1]===video &&
    landing.includes('href="media/roadmap-demo.mp4"'),'В плеере открыт урок, обзор доступен отдельно');
}
assert(Boolean(mediaManifest?.video && mediaManifest?.poster), 'Медиа-манифест содержит обязательные video и poster');
if (mediaManifest?.video && mediaManifest?.poster && !unchangedLocalSection('media')) {
  const landing = text('index.html');
  for (const [kind, item] of [['video', mediaManifest.video], ['poster', mediaManifest.poster]]) {
    const path = `media/${item.file}`;
    assert(existsSync(file(path)), `${kind}: файл ${path} существует`);
    if (!existsSync(file(path))) continue;
    const buffer = read(path);
    assert(buffer.length === item.bytes, `${path}: размер совпадает с манифестом`);
    assert(sha256(buffer) === item.sha256, `${path}: SHA-256 совпадает с манифестом`);
    // The original video poster stays integrity-checked; the landing may use
    // the existing catalog Gantt frame as its explicit, separately checked cover.
    if(kind==='video')assert(landing.includes(path), `${path}: файл подключен на лендинге`);
    else {
      const cover=landing.match(/<video\b[^>]*\bposter="([^"]+)"/)?.[1];
      assert(hasTutorial ? cover===tutorialFiles[1] : cover===path||cover==='catalog-img/f01_light.webp','Плеер использует проверенную обложку');
      assert(Boolean(cover&&existsSync(file(cover))), 'Обложка лендинга существует');
      assert(Boolean(cover&&landing.includes('id="demo-poster" src="'+cover+'"')), 'Видео и кнопка запуска используют одну обложку');
    }
    if (kind === 'poster') {
      const dimensions = jpegSize(buffer);
      assert(Boolean(dimensions), `${path}: корректный JPEG`);
      if (dimensions) {
        assert(dimensions.width === item.width && dimensions.height === item.height, `${path}: размеры ${item.width}×${item.height}`);
      }
    }
  }
  if(hasMediaSet){
    const film='media/roadmap-demo.mp4';
    assert(existsSync(file(film)) && validSoundFilm(read(film),mediaManifest.video,120,1440,810) &&
      mediaManifest.video.sourceVideoSha256==='0c76c5b3da6f496074e38ab1022f1f920dfbdec08f6f3ed9a819348e51a91fd4' &&
      mediaManifest.video.videoStreamSha256==='c3ec8701382063ff3d1f9a70abb85e442022abf143b3c04658d5ba36d395eb8e',
      'Обзор содержит звук и сохраняет исходный видеопоток');
  }else assert(mediaManifest.video.audio === false, 'Демо-манифест явно фиксирует отсутствие аудио');
  if (mediaManifest.renderMode !== undefined) {
    const digest=/^[a-f0-9]{64}$/;
    const origin=mediaManifest.renderOrigin;
    assert(['fresh','reused'].includes(mediaManifest.renderMode)&&digest.test(mediaManifest.renderKey||'')
      &&/^\d+\.\d+$/.test(origin?.version||'')&&/^\d{4}-\d{2}-\d{2}$/.test(origin?.generatedAt||'')
      &&Number.isFinite(Date.parse(origin?.renderedAt))&&origin.renderedAt===mediaManifest.renderedAt
      &&digest.test(origin?.appSha256||'')&&digest.test(origin?.catalogManifestSha256||''),
      'У ролика есть проверяемое происхождение, в том числе при повторном использовании');
    assert(mediaManifest.renderMode!=='fresh'||origin?.version===mediaManifest.version
      &&origin.generatedAt===mediaManifest.generatedAt&&origin.appSha256===mediaManifest.appSha256
      &&origin.catalogManifestSha256===mediaManifest.catalogManifestSha256,
      'Свежий рендер относится к текущему комплекту');
    assert(mediaManifest.catalogManifestSha256===sha256(read('catalog-img/media-manifest.json')),
      'Ролик сверен с текущим каталогом');
  }
  verifyFilmCatalogFrames(mediaManifest);
}

for (const legacy of ['demo.mp4', 'demo.webm', 'media/demo.mp4', 'media/demo.webm']) {
  assert(!existsSync(file(legacy)), `Устаревший медиафайл ${legacy} отсутствует`);
}

// 4. Каталог: ровно две темы на каждую функцию, каждый WebP проверен по hash и размеру.
const catalogManifest = parseJson('catalog-img/media-manifest.json');
assert(Boolean(catalogManifest?.files && typeof catalogManifest.files === 'object' && !Array.isArray(catalogManifest.files)
  && Object.keys(catalogManifest.files).length && Number.isInteger(catalogManifest?.expected?.files) && catalogManifest.expected.files > 0), 'Манифест каталога содержит обязательные files и expected.files');
if (catalogManifest?.files && catalogManifest?.expected && !unchangedLocalSection('catalog')) {
  const catalog = text('catalog.html');
  const entries = Object.entries(catalogManifest.files);
  const actualImages = allFiles
    .filter((path) => /^catalog-img\/f\d{2}_(?:light|dark)\.webp$/.test(path))
    .map((path) => basename(path))
    .sort();
  const declaredImages = entries.map(([name]) => name).sort();
  assert(entries.length === catalogManifest.expected.files, `В манифесте ${catalogManifest.expected.files} скриншота`);
  assert(JSON.stringify(actualImages) === JSON.stringify(declaredImages), 'Набор WebP каталога точно совпадает с манифестом');

  for (const [name, expected] of entries) {
    const path = `catalog-img/${name}`;
    assert(existsSync(file(path)), `${path}: файл существует`);
    if (!existsSync(file(path))) continue;
    const buffer = read(path);
    const dimensions = webpSize(buffer);
    assert(Boolean(dimensions), `${path}: корректный WebP`);
    if (dimensions) {
      assert(dimensions.width === expected.width && dimensions.height === expected.height, `${path}: размеры ${expected.width}×${expected.height}`);
    }
    assert(sha256(buffer) === expected.sha256, `${path}: SHA-256 совпадает`);
    assert(catalog.includes(path), `${path}: подключен в catalog.html`);
  }

  const featureIds = new Set(entries.map(([name]) => name.slice(0, 3)));
  const catalogCards = [...catalog.matchAll(/<article class=card\b/g)].length;
  assert(catalogCards === featureIds.size, `В каталоге ${featureIds.size} карточки функций`);
  const catalogLead = catalog.match(/<p\b[^>]*class=(?:"lead"|'lead'|lead)[^>]*>([\s\S]*?)<\/p>/)?.[1] || '';
  assert(catalogLead.includes('Roadmap') && /задач/.test(catalogLead) && ['календарь','Канбан','Скрам'].every(word=>catalog.includes(word)), 'Короткое введение объясняет назначение; возможности раскрыты в карточках каталога');
  const cardIds = [...catalog.matchAll(/<article class=card\b[^>]*data-n="(\d+)"/g)].map(match => 'f' + match[1].padStart(2, '0'));
  assert(cardIds.length === featureIds.size && new Set(cardIds).size === featureIds.size && cardIds.every(id => featureIds.has(id)), `Все ${featureIds.size} карточки соответствуют снимкам без пропусков и дублей`);
  for (const id of featureIds) {
    assert(catalogManifest.files[`${id}_light.webp`] && catalogManifest.files[`${id}_dark.webp`], `${id}: есть светлая и тёмная тема`);
  }
}

// Every language ships its own poster, film, and two images per card.
// A manifest can describe these fixed files but cannot expand the public allowlist.
if (hasMediaSet && !unchangedLocalSection('media')) {
  const manifest = parseJson(localizedManifest);
  const localized = manifest?.files;
  assert(manifest?.schema==='roadmap-localized-media/v1' &&
    JSON.stringify(Object.keys(localized||{}).sort())===JSON.stringify([...translatedFiles].sort()),
    'Манифест содержит все дополнительные ролики, обложки и обе темы каждой функции');
  const catalog=text('catalog.html'), landing=text('index.html');
  assert(landing.includes('switchVideoLanguage') && ['flight','story'].every(name=>
    landing.includes('id="'+name+'-art"') && landing.includes('id="'+name+'-open"')) &&
    catalog.includes('catalog-img/en/') && catalog.includes('catalog-img/fr/'),
    'Лендинг и каталог переключают медиа');
  const known = new Set();
  const profiles={demo:[120,1440,810],tutorial:[84,1920,1080],flight:[10,1280,720],story:[45,1280,720]};
  const tracks=new Set(), videos=new Set();
  for(const item of [mediaManifest?.video,parseJson('media/tutorial-manifest.json')?.video]) {
    tracks.add(item?.audioTrack?.sha256);
    videos.add(item?.videoStreamSha256);
  }
  for(const path of translatedFiles) {
    const record=localized?.[path];
    if(!record || !existsSync(file(path))){fail('Нет локализованного файла или его описания '+path);continue;}
    const data=read(path);
    const hash=sha256(data);
    const original=path.replace(/^catalog-img\/(en|fr)\//,'catalog-img/').replace(/-(?:en|fr)\.(mp4|jpg)$/,'.$1');
    const size=path.endsWith('.webp')?webpSize(data):path.endsWith('.jpg')?jpegSize(data):null;
    const profile=profiles[path.match(/^media\/roadmap-(\w+)/)?.[1]];
    const valid=path.endsWith('.webp')?size?.width===1440&&size.height===913:
      path.endsWith('.jpg')?size?.width===profile[1]&&size.height===profile[2]&&
        record.width===size.width&&record.height===size.height:
        validSoundFilm(data,record,...profile) && !tracks.has(record.audioTrack.sha256) &&
          !videos.has(record.videoStreamSha256);
    assert(valid && record.bytes===data.length && record.sha256===hash && !known.has(hash) &&
        (path===original || existsSync(file(original)) && hash!==sha256(read(original))), 'Проверена локализованная версия '+path);
    if(path.endsWith('.mp4')){
      tracks.add(record.audioTrack?.sha256);
      videos.add(record.videoStreamSha256);
    }
    const overview=path.match(/^media\/roadmap-demo-(en|fr)\.mp4$/);
    if(overview){
      const frames=Object.keys(mediaManifest?.sources || {}).filter(p=>p.startsWith('public/')).map(p=>p.slice(7));
      assert(frames.length===6 && Object.keys(record.sourceFrames || {}).length===6 &&
        frames.every(name=>record.sourceFrames[name] && record.sourceFrames[name]===localized?.['catalog-img/'+overview[1]+'/'+name]?.sha256),
        'Кадры обзора совпадают со снимками каталога · '+overview[1]);
    }
    known.add(hash);
  }
  assert(tracks.size===12 && videos.size===12,'У каждого ролика отдельная языковая версия и звуковая дорожка');
}

// 5. Схема данных должна оставаться валидным JSON Schema и не быть рабочим проектом.
const schema = parseJson('schemas/roadmap-data.schema.json');
assert(Boolean(schema && schema.$schema && schema.type && schema.properties?.roadmapData), 'Схема содержит обязательные $schema, type и properties.roadmapData');
if (schema) {
  assert(typeof schema.$schema === 'string' && schema.$schema.includes('json-schema.org'), 'Указана версия JSON Schema');
  assert(schema.type === 'object' && schema.properties?.roadmapData, 'Схема описывает roadmapData');
  assert(!Array.isArray(schema.roadmapData), 'В схеме нет встроенных рабочих задач');
}

console.log(`\nPublic build quality gate: ${passes.length} проверок пройдено.`);
if (failures.length) {
  console.error(`Обнаружено ошибок: ${failures.length}`);
  for (const message of failures) console.error(`  ✗ ${message}`);
  process.exitCode = 1;
} else {
  console.log('Ошибок не обнаружено.');
}
