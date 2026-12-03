'use strict';

// Cian's new-building format uses LayoutPhoto as the first image. Keep the
// original apartment plan in Photos while promoting the branded layout.
const branded = /(?:branded-|planirovka-na-podlozhke-|\/layouts\/auto-)/i;
const layoutPattern = /<LayoutPhoto\b[^>]*>[\s\S]*?<\/LayoutPhoto\s*>/i;
const photosPattern = /(<Photos\b[^>]*>)([\s\S]*?)(<\/Photos\s*>)/i;
const photoPattern = /<PhotoSchema\b[^>]*>[\s\S]*?<\/PhotoSchema\s*>/gi;
const urlPattern = /<FullUrl\b[^>]*>([\s\S]*?)<\/FullUrl\s*>/i;
function urlOf(block) { return block.match(urlPattern)?.[1]?.trim() || ''; }
function setDefault(block, value, closing) {
  const tag = /<IsDefault\b[^>]*(?:\/\s*>|>[\s\S]*?<\/IsDefault\s*>)/i;
  if (tag.test(block)) return block.replace(tag, `<IsDefault>${value}</IsDefault>`);
  return block.replace(new RegExp(`</${closing}\\s*>`, 'i'), `<IsDefault>${value}</IsDefault></${closing}>`);
}
function normalizeObject(block) {
  const layout = block.match(layoutPattern)?.[0] || '';
  const parts = block.match(photosPattern);
  const entries = parts ? [...parts[2].matchAll(photoPattern)].map(m => m[0]) : [];
  const brandedEntry = entries.find(entry => branded.test(urlOf(entry)));
  const existingLayoutUrl = urlOf(layout);
  const selectedUrl = branded.test(existingLayoutUrl) ? existingLayoutUrl : urlOf(brandedEntry || '');
  if (!selectedUrl) return block;
  const originalUrl = existingLayoutUrl && existingLayoutUrl !== selectedUrl ? existingLayoutUrl : '';
  let promoted = layout || '<LayoutPhoto><FullUrl></FullUrl></LayoutPhoto>';
  if (urlPattern.test(promoted)) promoted = promoted.replace(urlPattern, (_, value) => `<FullUrl>${selectedUrl}</FullUrl>`);
  else promoted = promoted.replace(/<\/LayoutPhoto\s*>/i, `<FullUrl>${selectedUrl}</FullUrl></LayoutPhoto>`);
  promoted = setDefault(promoted, 1, 'LayoutPhoto');
  let result = layout ? block.replace(layoutPattern, () => promoted) : block.replace(photosPattern, (_, open, contents, close) => `${promoted}\n${open}${contents}${close}`);
  if (!parts) return result;
  result = result.replace(photosPattern, (_, open, contents, close) => {
    const hasOriginal = originalUrl && entries.some(entry => urlOf(entry) === originalUrl);
    let next = contents.replace(photoPattern, entry => urlOf(entry) === selectedUrl ? '' : setDefault(entry, 0, 'PhotoSchema'));
    if (originalUrl && !hasOriginal) next = `\n      <PhotoSchema><FullUrl>${originalUrl}</FullUrl><IsDefault>0</IsDefault></PhotoSchema>${next}`;
    return `${open}${next}${close}`;
  });
  return result;
}
function normalizeCianFeed(xml) {
  const value = String(xml || '');
  if (!/^\s*(?:<\?xml[^?]*\?>\s*)?<feed\b/i.test(value) || !branded.test(value)) return value;
  return value.replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, normalizeObject);
}
module.exports = { normalizeCianFeed, normalizeObject };
