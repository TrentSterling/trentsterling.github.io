import { assetPath, el, loadJournal, commentary } from '../content.js';
const $ = id => document.getElementById(id), canvas = $('gallery'), ctx = canvas.getContext('2d');
const keys = new Set(), touches = new Set(), images = new Map();
let journal, x = 280, previous = 0, facing = 1, nearest = -1, inspected = null, padDown = false, padBackDown = false, commentaryOn = false;
const SPACING = 620, FLOOR = .73;
function clearInput() { keys.clear(); touches.clear(); previous = 0; padDown = false; }
function showExhibit() {
  if (!journal || nearest < 0 || $('exhibit').open) return;
  inspected = journal.entries[nearest]; clearInput();
  $('classification').textContent = [inspected.date, inspected.version, inspected.kind].filter(Boolean).join(' · ');
  $('exhibit-title').textContent = inspected.title; $('exhibit-body').replaceChildren(); $('exhibit-art').replaceChildren();
  for (const paragraph of inspected.body) $('exhibit-body').append(el('p', paragraph));
  for (const artifact of inspected.artifacts || []) {
    const figure = el('figure'), image = el('img'); image.src = assetPath(artifact.src, '../'); image.alt = artifact.alt; image.loading = 'lazy';
    figure.append(image, el('figcaption', artifact.label + ' · ' + artifact.type)); $('exhibit-art').append(figure);
  }
  $('entry-link').href = '../#entry-' + inspected.id; $('entry-link').textContent = 'Read this journal entry';
  commentaryOn = false; renderCommentary(); $('exhibit').showModal();
  history.replaceState(null, '', '#' + inspected.id);
}
function renderCommentary() {
  $('exhibit-commentary').replaceChildren(); $('exhibit-commentary').hidden = !commentaryOn;
  if (commentaryOn) $('exhibit-commentary').append(commentary(inspected, '../'));
  $('commentary').textContent = commentaryOn ? 'Hide commentary' : 'Show commentary'; $('commentary').setAttribute('aria-pressed', String(commentaryOn));
  $('commentary').hidden = !inspected?.commentary && !inspected?.audio;
}
$('commentary').onclick = () => { commentaryOn = !commentaryOn; renderCommentary(); };
$('close').onclick = () => $('exhibit').close();
$('exhibit').addEventListener('close', () => { $('exhibit-commentary').replaceChildren(); previous = 0; canvas.focus(); });
$('inspect').onclick = showExhibit;
window.addEventListener('keydown', event => {
  if (event.target.closest('select,input,textarea')) return;
  if (['KeyA','KeyD','ArrowLeft','ArrowRight'].includes(event.code) && !$('exhibit').open) { event.preventDefault(); keys.add(event.code); }
  if (event.code === 'KeyE' && !event.repeat) showExhibit();
});
window.addEventListener('keyup', event => keys.delete(event.code));
window.addEventListener('blur', clearInput); document.addEventListener('visibilitychange', clearInput);
for (const id of ['left','right']) {
  const button = $(id);
  button.onpointerdown = event => { event.preventDefault(); button.setPointerCapture(event.pointerId); touches.add(id); };
  for (const event of ['pointerup','pointercancel','lostpointercapture']) button.addEventListener(event, () => touches.delete(id));
}
function imageFor(entry) {
  const src = entry.artifacts?.[0]?.src; if (!src) return null;
  if (!images.has(src)) { const image = new Image(); image.src = assetPath(src, '../'); images.set(src, image); }
  const image = images.get(src); return image.complete && image.naturalWidth ? image : null;
}
function rectangle(x,y,w,h,color) { ctx.fillStyle = color; ctx.fillRect(Math.round(x),Math.round(y),Math.ceil(w),Math.ceil(h)); }
function text(value,x,y,size=16,color='#f4dba5') {ctx.fillStyle=color;ctx.font=`${size}px system-ui`;ctx.textAlign='center';ctx.fillText(value,x,y);}
function frame(now) {
  if (!journal) return;
  const dt = previous ? Math.min((now-previous)/1000,.05) : 0; previous = now;
  const w = innerWidth, h = innerHeight, dpr = Math.min(devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(w*dpr) || canvas.height !== Math.round(h*dpr)) {canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);}
  ctx.setTransform(dpr,0,0,dpr,0,0);
  let axis = (keys.has('KeyD') || keys.has('ArrowRight') || touches.has('right') ? 1:0) - (keys.has('KeyA') || keys.has('ArrowLeft') || touches.has('left') ? 1:0);
  const pad = navigator.getGamepads?.()?.find?.(p=>p?.connected && p.mapping==='standard');
  if (pad && document.hasFocus()) {
    if (Math.abs(pad.axes[0] || 0)>.2) axis += pad.axes[0];
    const pressed = !!pad.buttons[0]?.pressed; if (pressed && !padDown) showExhibit(); padDown=pressed;
    const back = !!pad.buttons[1]?.pressed; if (back && !padBackDown && $('exhibit').open) $('exhibit').close(); padBackDown=back;
  } else padDown=false;
  if (!$('exhibit').open && !document.hidden && document.hasFocus()) {x=Math.max(60,Math.min(journal.entries.length*SPACING-60,x+Math.max(-1,Math.min(1,axis))*260*dt));if(axis)facing=Math.sign(axis);}
  const index=Math.max(0,Math.min(journal.entries.length-1,Math.round((x-SPACING/2)/SPACING)));
  window.__museum = { x, nearest: index, entryId: journal.entries[index].id, focused: document.hasFocus(), axis, keys:[...keys], dialogOpen: $('exhibit').open, frameTime: now };
  if(index!==nearest){nearest=index;$('nearby').textContent=journal.entries[index].title;$('exhibits').value=String(index);}
  const floor=h*FLOOR, scale=Math.min(1,w/800), room=SPACING*scale, offset=w/2-x*scale;
  rectangle(0,0,w,h,'#10292d'); rectangle(0,floor,w,h-floor,'#6b533a');
  for(let k=Math.floor((-offset)/room)-1;k<Math.ceil((w-offset)/room)+1;k++){
    const px=offset+k*room;
    rectangle(px,150,room-4,floor-150,'#244246');
    for(let y=170;y<floor;y+=32) for(let bx=0;bx<room;bx+=75) { rectangle(px+bx+(Math.floor(y/32)%2)*20,y,72,29,'#29484a'); }
    rectangle(px+5,155,20,floor-155,'#9d8054');rectangle(px+1,150,28,12,'#d4b376');rectangle(px+1,floor-10,28,10,'#d4b376');
    rectangle(px+5,170,20,4,'#62a3a0');rectangle(px+6,180,4,floor-190,'#b99a62');
    if(k<0 || k>=journal.entries.length)continue;
    const entry=journal.entries[k], image=imageFor(entry), fx=px+room*.13, fy=Math.max(185,floor*.38), fw=room*.74, fh=Math.min(fw*.55,floor-fy-55);
    rectangle(fx-7,fy-7,fw+14,fh+14,'#c09a60');rectangle(fx-3,fy-3,fw+6,fh+6,'#3b3429');
    if(image){const s=Math.min(fw/image.width,fh/image.height);ctx.drawImage(image,fx+(fw-image.width*s)/2,fy+(fh-image.height*s)/2,image.width*s,image.height*s);}
    else {rectangle(fx,fy,fw,fh,'#18363b');text(entry.version||entry.kind,px+room/2,fy+fh/2,20*scale);}
    text(entry.date+' · '+(entry.artifacts?.[0]?.type==='concept'?'GENERATED CONCEPT':entry.artifacts?.[0]?.type || entry.kind),px+room/2,fy-20,Math.max(12,14*scale),'#acc7bd');
    const label=entry.title.length>38?entry.title.slice(0,36)+'…':entry.title;text(label,px+room/2,fy+fh+28,Math.max(12,16*scale));
    const glow=ctx.createRadialGradient(px+room/2,fy-12,0,px+room/2,fy-12,room*.5);glow.addColorStop(0,'#e9ae4426');glow.addColorStop(1,'#e9ae4400');ctx.fillStyle=glow;ctx.fillRect(px,150,room,floor-150);
  }
  for(let px=(offset%64)-64;px<w;px+=64){rectangle(px,floor,62,10,'#c1a16d');rectangle(px+2,floor+12,60,20,'#96764e');}
  const mx=w/2, my=floor, bob=axis && !$('exhibit').open?Math.sin(now*.018)*2:0;
  ctx.save();ctx.translate(mx,my+bob);ctx.scale(facing,1);
  rectangle(-12,-24,9,24,'#303735');rectangle(3,-24,9,24,'#303735');rectangle(-14,-48,28,25,'#beaa77');rectangle(-19,-45,6,22,'#d7ac76');rectangle(14,-45,6,22,'#d7ac76');rectangle(-12,-65,25,19,'#e0ad72');rectangle(7,-60,4,4,'#263334');rectangle(-17,-70,36,7,'#63432b');rectangle(-11,-80,24,12,'#815831');rectangle(-13,-48,26,6,'#b34932');rectangle(7,-43,7,13,'#b34932');ctx.restore();
  requestAnimationFrame(frame);
}
try {
  journal=await loadJournal('../DEVLOG.json');
  journal.entries.forEach((entry,index)=>{const option=el('option',entry.title);option.value=String(index);$('exhibits').append(option);});
  $('exhibits').onchange=()=>{x=(Number($('exhibits').value)+.5)*SPACING;clearInput();};
  const initial=journal.entries.findIndex(entry=>entry.id===location.hash.slice(1));if(initial>=0)x=(initial+.5)*SPACING;
  requestAnimationFrame(frame);
} catch(error){$('nearby').textContent='The museum could not open: '+error.message;}
