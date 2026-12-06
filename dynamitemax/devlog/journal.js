import { assetPath, linkURL, el, loadJournal, commentary } from './content.js';
const $ = id => document.getElementById(id);
let newest = false, journal, showCommentary = false;
function render() {
  const ordered = newest ? [...journal.entries].reverse() : journal.entries;
  $('entries').replaceChildren(); $('chapters').replaceChildren();
  for (const entry of ordered) {
    const article = el('article'); article.id = 'entry-' + entry.id;
    const anchor = el('a', entry.title); anchor.href = '#' + article.id; $('chapters').append(anchor);
    article.append(el('div', [entry.date, entry.version, entry.kind].filter(Boolean).join(' · '), 'meta'), el('h2', entry.title));
    for (const paragraph of entry.body) article.append(el('p', paragraph));
    if (entry.artifacts?.length) {
      const gallery = el('div', undefined, 'artifacts');
      for (const artifact of entry.artifacts) {
        const figure = el('figure'), image = el('img'); image.src = assetPath(artifact.src);
        image.alt = artifact.alt; image.loading = 'lazy'; image.decoding = 'async';
        figure.append(image, el('figcaption', artifact.label + ' · ' + artifact.type)); gallery.append(figure);
      }
      article.append(gallery);
    }
    if (showCommentary && (entry.commentary || entry.audio)) article.append(commentary(entry));
    for (const link of entry.links || []) {
      const p = el('p'), a = el('a', link.label); a.href = linkURL(link.url); a.target = '_blank'; a.rel = 'noopener noreferrer'; p.append(a); article.append(p);
    }
    const exhibit = el('a', 'Visit this exhibit'); exhibit.href = './museum/#' + entry.id; article.append(exhibit);
    $('entries').append(article);
  }
  $('order').textContent = newest ? 'Show oldest first' : 'Show newest first'; $('order').setAttribute('aria-pressed', String(newest));
  $('commentary').textContent = showCommentary ? 'Hide commentary' : 'Show commentary'; $('commentary').setAttribute('aria-pressed', String(showCommentary));
}
try {
  journal = await loadJournal('./DEVLOG.json'); $('title').textContent = journal.title; $('subtitle').textContent = journal.subtitle;
  $('credit').textContent = journal.author + ' · Updated ' + journal.updated + ' · Commentary drafts are optional. Historical and generated material is labeled.';
  render();
  $('order').addEventListener('click', () => { newest = !newest; render(); });
  $('commentary').addEventListener('click', () => { showCommentary = !showCommentary; render(); });
} catch (error) { $('entries').replaceChildren(el('p', error.message)); $('order').disabled = true; $('commentary').disabled = true; }
