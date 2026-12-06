// One independently loaded model for the journal and the museum.
export function assetPath(src, base = './') {
  if (typeof src !== 'string' || !/^assets\/[a-zA-Z0-9_-]+\.(webp|png|jpg|jpeg|gif|mp4|ogg|mp3)$/.test(src)) throw Error('Invalid archive asset');
  return base + src;
}
export function linkURL(src) {
  const url = new URL(src, location.href);
  if (url.protocol !== 'https:') throw Error('Invalid archive link');
  return url.href;
}
export function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
export async function loadJournal(url) {
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw Error('Archive HTTP ' + response.status);
  const journal = await response.json();
  if (journal.schemaVersion !== 1 || !Array.isArray(journal.entries)) throw Error('Unsupported archive schema');
  const ids = new Set();
  for (const entry of journal.entries) {
    if (!/^[a-z0-9-]+$/.test(entry.id) || ids.has(entry.id) || !Array.isArray(entry.body)) throw Error('Invalid archive entry');
    ids.add(entry.id);
    for (const artifact of entry.artifacts || []) assetPath(artifact.src);
    if (entry.audio) assetPath(entry.audio.src);
  }
  return journal;
}
export function commentary(entry, base = './') {
  const aside = el('section', undefined, 'commentary');
  aside.append(el('small', entry.commentaryStatus === 'approved' ? 'DEVELOPER COMMENTARY' : 'DEVELOPER COMMENTARY · DRAFT'));
  if (entry.commentary) aside.append(el('blockquote', entry.commentary));
  if (entry.audio) {
    const audio = el('audio'); audio.controls = true; audio.preload = 'none';
    audio.src = assetPath(entry.audio.src, base); aside.append(audio);
    aside.append(el('p', entry.audio.label || 'Optional recorded commentary'));
  }
  return aside;
}
