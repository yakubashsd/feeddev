'use strict';
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SectionIdRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const norm = value => String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('ru');
  function sanitize(rules) {
    if (!Array.isArray(rules)) return [];
    return rules.slice(0, 1000).map(rule => ({
      complex: String(rule?.complex || '').trim().slice(0, 300),
      section: String(rule?.section || '').trim().slice(0, 300),
      complexId: String(rule?.complexId || '').trim().slice(0, 100),
      houseId: String(rule?.houseId || '').trim().slice(0, 100)
    })).filter(rule => rule.section && (rule.complexId || rule.houseId));
  }
  function apply(item, rules) {
    const rule = rules.find(r => norm(r.complex) === norm(item.complexName || item.buildingName || (item.avitoNewDevelopmentId ? `Новостройка Avito ${item.avitoNewDevelopmentId}` : item.address) || 'Без названия') && norm(r.section) === norm(item.sectionNumber));
    if (!rule) return item;
    return { ...item, ...(rule.complexId ? { complexId: rule.complexId } : {}), ...(rule.houseId ? { houseId: rule.houseId } : {}) };
  }
  return { sanitize, apply, norm };
});
