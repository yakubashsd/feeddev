'use strict';
const { XMLValidator } = require('fast-xml-parser');
const codec = require('./feed-codec');
const sectionRules = require('./section-id-rules');
const { normalizeObject } = require('./cian-layout');
const formats = {
  cian: { root: 'feed', tag: 'object', id: /<ExternalId\b[^>]*>([^<]+)<\/ExternalId>/i },
  avito: { root: 'Ads', tag: 'Ad', id: /<Id\b[^>]*>([^<]+)<\/Id>/i },
  yandex: { root: 'realty-feed', tag: 'offer', id: /\binternal-id\s*=\s*["']([^"']+)["']/i },
  domclick: { root: 'DomclickFeed', tag: 'Offer', id: /<ExternalId\b[^>]*>([^<]+)<\/ExternalId>/i }
};
const build = { cian: codec.buildCianXml, avito: codec.buildAvitoXml, yandex: codec.buildYandexXml, domclick: codec.buildDomclickXml };
function blocks(xml, format) {
  const def = formats[format];
  if (!def) throw Error('Неизвестный формат опубликованного фида');
  const pattern = new RegExp(`<${def.tag}\\b[^>]*>[\\s\\S]*?<\\/${def.tag}>`, 'gi');
  return [...String(xml).matchAll(pattern)].map(m => ({ block: m[0], id: m[0].match(def.id)?.[1]?.trim() || '', index: m.index, end: m.index + m[0].length }));
}
function priceInBlock(block, format, price) {
  if (!price) return block;
  const escaped = String(price).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (format === 'yandex') return block.replace(/(<price\b[^>]*>[\s\S]*?<value\b[^>]*>)[\s\S]*?(<\/value>)/i, (_, a, b) => a + escaped + b);
  return block.replace(/(<Price\b[^>]*>)[\s\S]*?(<\/Price>)/i, (_, a, b) => a + escaped + b);
}
const brandedPattern = /(?:branded-|planirovka-na-podlozhke-|\/layouts\/auto-)/i;
function imageEntries(block, format) {
  if (format === 'yandex') return block.match(/<image\b[^>]*>[\s\S]*?<\/image>/gi) || [];
  const container = format === 'avito' ? block.match(/<Images\b[^>]*>[\s\S]*?<\/Images>/i)?.[0] : block.match(/<Photos\b[^>]*>[\s\S]*?<\/Photos>/i)?.[0];
  if (!container) return [];
  const entry = format === 'cian' ? /<PhotoSchema\b[^>]*>[\s\S]*?<\/PhotoSchema>/gi : format === 'avito' ? /<Image\b[^>]*\/?\s*>/gi : /<Photo\b[^>]*>[\s\S]*?<\/Photo>/gi;
  return container.match(entry) || [];
}
function firstBranded(block, format, url) {
  const entries = imageEntries(block, format);
  const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const escaped = url ? escape(url) : '';
  let first = escaped ? (format === 'cian' ? `<PhotoSchema><FullUrl>${escaped}</FullUrl><IsDefault>1</IsDefault></PhotoSchema>` : format === 'avito' ? `<Image url="${escaped}"/>` : format === 'yandex' ? `<image tag="plan">${escaped}</image>` : `<Photo>${escaped}</Photo>`) : entries.find(entry => brandedPattern.test(entry));
  if (!first) return format === 'cian' ? normalizeObject(block) : block;
  let ordered = [first, ...entries.filter(entry => entry !== first && !(escaped && brandedPattern.test(entry)))];
  if (format === 'cian') ordered = ordered.map((entry, index) => entry.replace(/(<IsDefault\b[^>]*>)[\s\S]*?(<\/IsDefault>)/i, (_, a, b) => `${a}${index ? 0 : 1}${b}`));
  if (format === 'yandex') {
    ordered = ordered.map((entry, index) => index ? entry.replace(/\s+tag\s*=\s*(["'])plan\1/i, '') : entry);
    if (!entries.length) return block.replace(/<\/offer>\s*$/i, `${first}\n  </offer>`);
    let replaced = false;
    return block.replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, () => { if (replaced) return ''; replaced = true; return ordered.join('\n    '); });
  }
  const container = format === 'avito' ? 'Images' : 'Photos';
  const pattern = new RegExp(`(<${container}\\b[^>]*>)[\\s\\S]*?(<\\/${container}>)`, 'i');
  if (!pattern.test(block)) throw Error('В опубликованном объекте отсутствует блок изображений');
  let result = block.replace(pattern, (_, open, close) => `${open}\n      ${ordered.join('\n      ')}\n    ${close}`);
  if (format === 'cian') result = normalizeObject(result);
  return result;
}
function checked(items, label) {
  if (!items.length) throw Error(`${label} не содержит объектов`);
  const ids = new Set();
  for (const item of items) {
    if (!item.id || ids.has(item.id)) throw Error(`${label}: отсутствует или повторяется идентификатор объекта`);
    ids.add(item.id);
  }
}
function applySectionIdsToBlock(block, platform, item, rules, previous) {
  if (!rules.length || !['cian', 'yandex'].includes(platform)) return block;
  const mapped = sectionRules.apply(item, rules);
  if (mapped === item && (!previous || sectionRules.apply(previous, rules) === previous)) return block;
  const replace = (text, tag, value) => {
    const pattern = new RegExp(`<${tag}\\b[^>]*?(?:/>|>[\\s\\S]*?</${tag}>)`, 'i');
    if (!pattern.test(text)) throw Error(`Не найден тег ${tag} для ID секции`);
    const escaped = String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return text.replace(pattern, () => `<${tag}>${escaped}</${tag}>`);
  };
  if (platform === 'cian') {
    const schema = /<JKSchema\b[^>]*>[\s\S]*?<\/JKSchema>/i;
    if (!schema.test(block)) throw Error('Нет JKSchema для ID секции');
    return block.replace(schema, jk => {
      const start = jk.search(/<House\b/i);
      if (start < 0) throw Error('Нет House для ID секции');
      let complex = replace(jk.slice(0, start), 'Id', mapped.complexId);
      if (mapped.complexName !== previous?.complexName) complex = replace(complex, 'Name', mapped.complexName);
      const house = replace(jk.slice(start), 'Id', mapped.houseId);
      return complex + replace(house, 'SectionNumber', mapped.sectionNumber);
    });
  }
  block = replace(block, 'yandex-building-id', mapped.complexId);
  block = replace(block, 'yandex-house-id', mapped.houseId);
  if (mapped.complexName !== previous?.complexName) block = replace(block, 'building-name', mapped.complexName);
  return replace(block, 'building-section', mapped.sectionNumber);
}
async function synchronize({ sourceXml, currentXml, platform, manualOverrides = {}, sectionIdRules = [], brandNew }) {
  sectionIdRules = sectionRules.sanitize(sectionIdRules);
  if (XMLValidator.validate(sourceXml) !== true || XMLValidator.validate(currentXml) !== true) throw Error('Некорректный XML источника или опубликованного фида');
  const root = String(currentXml).replace(/^\s*<\?xml[^?]*\?>/i, '').match(/^\s*<([\w-]+)\b/i)?.[1]?.toLowerCase();
  if (!formats[platform] || root !== formats[platform].root.toLowerCase()) throw Error('Формат опубликованного фида не соответствует площадке');
  const source = codec.parseXmlFile(sourceXml);
  const rawSource = blocks(sourceXml, source.platform);
  checked(rawSource, 'Источник');
  if (rawSource.length !== source.objects.length) throw Error('Не удалось прочитать все объекты источника');
  const published = blocks(currentXml, platform);
  checked(published, 'Опубликованный фид');
  const publishedObjects = new Map(codec.parseXmlFile(currentXml).objects.map(item => [String(item.externalId), item]));
  const byId = new Map(source.objects.map(item => [String(item.externalId), item]));
  const publishedIds = new Set(published.map(item => item.id));
  if (byId.size !== rawSource.length) throw Error('Не удалось однозначно сопоставить объекты источника');
  let result = '', cursor = 0;
  for (const item of published) {
    result += currentXml.slice(cursor, item.index); cursor = item.end;
    const upstream = byId.get(item.id);
    if (!upstream) continue;
    const price = manualOverrides[item.id]?.price ?? upstream.price;
    let updated = priceInBlock(item.block, platform, price);
    const previous = publishedObjects.get(item.id);
    const overrides = manualOverrides[item.id] || {};
    const candidate = { ...upstream, houseId: overrides.houseId ?? upstream.houseId,
      complexId: overrides.complexId ?? upstream.complexId };
    // Refresh stale IDs only within the same complex and section. Explicit rules take priority.
    let rules = sectionIdRules;
    if (platform === source.platform && ['cian','yandex'].includes(platform) &&
        previous && candidate.sectionNumber && candidate.complexName &&
        sectionRules.norm(candidate.sectionNumber) === sectionRules.norm(previous.sectionNumber) &&
        sectionRules.norm(candidate.complexName) === sectionRules.norm(previous.complexName) &&
        candidate.houseId && candidate.complexId &&
        (candidate.houseId !== previous.houseId || candidate.complexId !== previous.complexId) &&
        sectionRules.apply(candidate, rules) === candidate) {
      rules = [{ complex: candidate.complexName, section: candidate.sectionNumber,
        houseId: candidate.houseId, complexId: candidate.complexId }];
    }
    updated = applySectionIdsToBlock(updated, platform, candidate, rules, previous);
    const hasBranded = imageEntries(updated, platform).some(entry => brandedPattern.test(entry)) || (platform === 'cian' && brandedPattern.test(updated.match(/<LayoutPhoto\b[^>]*>[\s\S]*?<\/LayoutPhoto>/i)?.[0] || ''));
    const previousLayout = publishedObjects.get(item.id)?.layoutPhoto || '';
    const layoutChanged = platform === 'avito' && hasBranded && previousLayout && upstream.layoutPhoto && previousLayout !== upstream.layoutPhoto;
    if ((!hasBranded || layoutChanged) && brandNew) {
      const brandedUrl = await brandNew(upstream);
      if (!brandedUrl) throw Error(`Не удалось создать планировку для объекта ${item.id}`);
      if (layoutChanged) {
        const xmlEscape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        updated = updated.replace(/<Images\b[^>]*>[\s\S]*?<\/Images>/i, images => images.split(xmlEscape(previousLayout)).join(xmlEscape(upstream.layoutPhoto)));
      }
      updated = firstBranded(updated, platform, brandedUrl);
    } else if (hasBranded) updated = firstBranded(updated, platform);
    result += updated;
  }
  result += currentXml.slice(cursor);
  const additions = source.objects.filter(item => !publishedIds.has(String(item.externalId)));
  let inserted = '';
  for (let item of additions) {
    if (platform === 'cian' || platform === 'yandex') item = sectionRules.apply(item, sectionIdRules);
    if (brandNew) {
      const brandedUrl = await brandNew(item);
      if (!brandedUrl) throw Error(`Не удалось создать планировку для объекта ${item.externalId}`);
      item.photos = [brandedUrl, ...String(item.photos || '').split(/\n+/).filter(Boolean)].join('\n');
    }
    const block = blocks(build[platform]([item]), platform)[0]?.block;
    if (!block) throw Error(`Не удалось сформировать объект ${item.externalId}`);
    inserted += `\n  ${block}\n`;
  }
  if (inserted) {
    const close = new RegExp(`</${formats[platform].root}\\s*>`, 'i');
    if (!close.test(result)) throw Error('Не найден конец опубликованного фида');
    result = result.replace(close, match => inserted + match);
  }
  if (XMLValidator.validate(result) !== true) throw Error('Не удалось сформировать корректный XML');
  return { xml: result, sourceFormat: source.platform, sourceObjects: source.objects.length, matched: published.length - published.filter(item => !byId.has(item.id)).length, added: additions.length };
}
module.exports = { synchronize, blocks };
