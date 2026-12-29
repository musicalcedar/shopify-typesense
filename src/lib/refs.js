// Medidas y cantidades («1.4mm», «3/4M», «12x10», «240W»): no son referencias.
const MEASURE = /^\d+(?:[.,/]\d+)*(?:mm|cm|mts?|m|ft|in|w|v|a|gb|hz|khz|th|pcs|pzs?|x\d+\w*)?$/;

/**
 * Partes por las que un cliente busca una referencia sin escribir su prefijo.
 * El índice guarda «CT-S300» como un solo término (cts300), así que «s300» no
 * lo encuentra. Aquí se corta en guiones y en cada cambio letra/cifra:
 * «Ct-s300» → s300, 300 · «Jbs1057» → 1057 · «Wa-47jr-blk» → 47jr, 47jrblk.
 * Una cifra nunca se parte: «s30» no sale de S300. Los tramos que empiezan
 * por el principio de la palabra se omiten; esos ya se buscan por el título.
 */
export function productRefs(title) {
  const refs = new Set();
  const words = String(title || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .split(/[^a-z0-9./-]+/);

  for (const word of words) {
    if (!/[a-z]/.test(word) || !/\d/.test(word) || MEASURE.test(word)) continue;
    const parts = word.match(/[a-z]+|\d+/g);
    for (let start = 1; start < parts.length; start += 1) {
      let ref = '';
      for (let end = start; end < parts.length; end += 1) {
        ref += parts[end];
        if (isUseful(ref)) refs.add(ref);
      }
    }
  }
  return [...refs];
}

// Con letra inicial basta «s1»; una cifra suelta necesita tres dígitos para
// no convertir tallas y cantidades en referencias.
function isUseful(ref) {
  if (/^\d+$/.test(ref)) return ref.length >= 3;
  if (/^\d/.test(ref)) return ref.length >= 4;
  return /\d/.test(ref);
}
