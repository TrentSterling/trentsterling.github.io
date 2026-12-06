import {offerContract,toolSpec,validateState} from './progression.mjs';
const money=cents=>{const n=BigInt(cents);return `$${(n/100n).toLocaleString('en-US')}.${(n%100n).toString().padStart(2,'0')}`;};
const count=n=>BigInt(n).toLocaleString('en-US');
// Call render only after state changes. Callbacks must dispatch through the host command queue.
// No gameplay logic depends on the DOM or on this panel being mounted.
export function mountHarvestHUD(root,{dispatch,onError=console.error,devlogHref='./chronicle/'}){
  if(!(root instanceof HTMLElement)||typeof dispatch!=='function')throw Error('Host element and command dispatcher required');
  const el=(tag,content)=>{const e=document.createElement(tag);if(content!==undefined)e.textContent=content;return e;};
  let active=true,busy=false,last;
  function button(label,command,disabled=false){const b=el('button',label);b.type='button';b.disabled=disabled||busy;b.addEventListener('click',async()=>{
    if(busy||!active)return;busy=true;render(...last);
    try{await dispatch(command);}catch(e){onError(e);}finally{busy=false;if(active)render(...last);}
  });return b;}
  function render(state,availableUnits){
    if(!active)return;const s=validateState(state);last=[s,availableUnits];
    const panel=el('section');panel.className='hb-harvest';panel.setAttribute('aria-label','Harvest progression');
    const title=el('h2',s.mode==='sandbox'?'Free harvest':'The Last Plot');panel.append(title);
    if(s.mode==='campaign'){
      panel.append(el('p',`${money(s.balanceCents)} · ${toolSpec(s,'tractor').widthM.toFixed(1)} m cutter`));
      if(s.active){const text=`${s.active.title} · ${count(s.active.progressUnits)} / ${count(s.active.targetUnits)} units`;panel.append(el('p',text));const p=el('progress');p.max=Number(s.active.targetUnits);p.value=Number(s.active.progressUnits);p.setAttribute('aria-label',text);panel.append(p,button('Cancel contract',{type:'cancel-contract'}));}
      else {const offer=offerContract(s,availableUnits);if(offer)panel.append(button(`${offer.title}: deliver ${count(offer.targetUnits)} units`,{type:'accept-contract',id:offer.id}));else panel.append(el('p','No verified harvest offer currently available.'))}
      if(s.ownedAttachment!=='wide')panel.append(button('Wide cutter · $150.00',{type:'purchase-wide'},BigInt(s.balanceCents)<15000n));
    }else panel.append(el('p','All attachments available. Deliveries do not change campaign money or contracts.'));
    panel.append(button(s.mode==='campaign'?'Enter sandbox':'Return to campaign',{type:'set-mode',mode:s.mode==='campaign'?'sandbox':'campaign'}));
    panel.append(button('Sell cargo at barn',{type:'deliver'}));
    const link=el('a','Engineering journal');link.href=devlogHref;panel.append(link);
    root.replaceChildren(panel);
  }
  return {render,dispose(){active=false;root.replaceChildren();}};
}
