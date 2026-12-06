const $=id=>document.getElementById(id), frame=$('game'), held=new Set();
let run=null,lastReceipt=null,lastUpdate=0,launchToken=0,lastSequence=null;
const state=$('run-state');
function game(){return frame.contentWindow;}
function key(code,down){const w=game();w.dispatchEvent(new w.KeyboardEvent(down?'keydown':'keyup',{code,key:code==='Space'?' ':code.replace('Key','').toLowerCase(),bubbles:true}));if(down)held.add(code);else held.delete(code);}
function stop(message='Stopped.'){launchToken++;for(const code of [...held])key(code,false);run=null;state.textContent=message;}
function load(){stop('Loading renderer.');frame.src=`../?lab=replay&movement=${encodeURIComponent($('movement').value)}&renderer=${encodeURIComponent($('renderer').value)}&occlusion=${encodeURIComponent($('occlusion').value)}&pose=${encodeURIComponent($('pose').value)}&ao=${encodeURIComponent($('ao').value)}`;}
$('renderer').onchange=load;
$('movement').onchange=load;
$('occlusion').onchange=load;
$('pose').onchange=load;
$('ao').onchange=load;
$('stop').onclick=()=>{stop();game().__dmReplay?.cancel();};
$('reset').onclick=()=>{stop();const d=game().document;const reset=d.getElementById('reset-world')||d.getElementById('reset-temple');if(reset){reset.click();state.textContent='World reset requested.';}else{frame.src=frame.src;state.textContent='Reloading original world.';}};
const views={golden:[-12,14,1],front:[0,0,1],depth:[-35,28,1],close:[-12,14,1.65]};
for(const button of document.querySelectorAll('[data-view]'))button.onclick=()=>{const w=game();const values=views[button.dataset.view];for(const[id,value]of ['yaw','pitch','zoom'].map((id,i)=>[id,values[i]])){const input=w.document.getElementById(id);if(input){input.value=value;input.dispatchEvent(new w.Event('input',{bubbles:true}));}}state.textContent=`Camera preset: ${button.textContent}.`;};
for(const button of document.querySelectorAll('[data-scenario]'))button.onclick=()=>{
  stop();game().__dmReplay?.cancel();lastSequence=null;const w=game(),d=w.__dm;
  if(!d?.ready){state.textContent='Renderer is not ready. Inspect its reported error.';return;}
  w.document.getElementById(button.dataset.scenario==='settlement'?'reset-world':'reset-max')?.click();w.focus();w.document.getElementById('world')?.focus();
  const events=button.dataset.scenario==='movement'?[[0,'KeyD',1],[12,'Space',1],[13,'Space',0],[70,'KeyD',0],[80,'KeyA',1],[92,'Space',1],[93,'Space',0],[150,'KeyA',0]]:button.dataset.scenario==='settlement'?[[0,'KeyG',1],[1,'KeyG',0]]:Array.from({length:8},(_,i)=>[[i*18,'KeyG',1],[i*18+1,'KeyG',0]]).flat();
  const token=launchToken;
  state.textContent='Starting sequence after the reset frame.';
  w.requestAnimationFrame(()=>w.requestAnimationFrame(()=>{
    if(token!==launchToken)return;
    run={name:button.dataset.scenario,start:w.__dm.player?.ticks||0,events,cursor:0,end:button.dataset.scenario==='movement'?180:button.dataset.scenario==='settlement'?360:270,startedAt:new Date().toISOString()};state.textContent=`Running ${run.name}. Keep game frame focused.`;
  }));
};
function sample(now){
  const d=game()?.__dm;
  if(d){
    if(run){const tick=(d.player?.ticks||0)-run.start;
      if(tick<0){stop('Sequence stopped because simulation reset.');}
      else{while(run && run.cursor<run.events.length && run.events[run.cursor][0]<=tick){const [,code,down]=run.events[run.cursor++];key(code,!!down);}if(run && tick>=run.end){
        const b=d.boom||[],snapshot=d.snapshot?d.snapshot():JSON.parse(JSON.stringify(d));
        if(run.name==='settlement'&&!run.recovery){
          lastSequence={name:'settlement',method:'Observed browser input; stationary and movement recovery are separate results',stationary:snapshot,stationaryDrained:b[1]>0&&b[1]===b[6]&&!b[4]&&!b[5],recovery:null};
          if(!lastSequence.stationaryDrained){
            for(const code of [...held])key(code,false);
            run={...run,recovery:true,start:d.player.ticks,events:[[0,'KeyD',1],[0,'Space',1],[8,'Space',0],[60,'Space',1],[68,'Space',0],[120,'KeyD',0]],cursor:0,end:600};
            state.textContent='Stationary material retained. Moving and jumping clear, then observing recovery.';
          }else stop(`Sequence complete. Stationary: ${b[6]} / ${b[1]} material returned. No recovery needed.`);
        }else{
          if(run.name==='settlement'){lastSequence.recovery=snapshot;lastSequence.recoveryDrained=b[1]>0&&b[1]===b[6]&&!b[4]&&!b[5];}
          stop(run.name==='settlement'?`Sequence complete. Stationary retained material; after movement: ${b[6]||0} / ${b[1]||0} returned, ${b[4]||0} active, ${b[5]||0} queued. Browser observation, not the exhaustive material oracle.`:'Sequence complete. Review the receipt and image.');
        }
      }}
    }
    if(now-lastUpdate>500){lastUpdate=now;lastReceipt={capturedAt:new Date().toISOString(),url:frame.src,method:'Same-origin developer lab, synthetic command sequences',sequence:run?{name:run.name,startTick:run.start,nextEvent:run.cursor}:null,completedSequence:lastSequence,physicalDeviceQualified:false,diagnostics:d.snapshot?d.snapshot():JSON.parse(JSON.stringify(d))};
      const boom=d.boom||d.destruction||{};
      $('receipt').textContent=JSON.stringify({version:d.version,movementPreset:d.movementPreset,ready:d.ready,renderer:d.renderer,adapter:d.adapter,frames:d.frames,frameMs:d.frameMs,cpuSubmitMs:d.cpuSubmitMs,player:d.player,actorPose:d.actorPose,ambientOcclusion:d.ambientOcclusion,audio:d.audio,playtest:d.playtest,boom,completedSequence:lastSequence,meshQuads:d.quads,memoryBytes:d.wasmMemoryBytes,errors:d.errors},null,2);
      if(!run && state.textContent==='Loading renderer.'&&d.ready)state.textContent='Ready. Choose a controlled view or action sequence.';
    }
  }
  requestAnimationFrame(sample);
}
$('download').onclick=()=>{if(!lastReceipt)return;const url=URL.createObjectURL(new Blob([JSON.stringify(lastReceipt,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=`dynamite-lab-${new Date().toISOString().replace(/[:.]/g,'-')}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
window.addEventListener('pagehide',()=>stop());
load();requestAnimationFrame(sample);

function focusGame(){game().focus();game().document.getElementById('world')?.focus();}
let replayError='';
async function replayAction(action){
  stop();replayError='';
  try{const api=game().__dmReplay;if(!api)throw new Error('Wait for the lab renderer.');if(await action(api)!==false)focusGame();}
  catch(error){replayError=error.message;$('replay-state').textContent=replayError;}
}
$('record').onclick=()=>replayAction(api=>api.record());
$('record-stop').onclick=()=>replayAction(api=>api.stop());
$('replay').onclick=()=>replayAction(api=>api.replay());
$('replay-save').onclick=()=>replayAction(api=>{
  const url=URL.createObjectURL(new Blob([JSON.stringify(api.export())],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download='dynamite-replay.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
});
$('replay-load').onchange=event=>replayAction(async api=>{
  const file=event.target.files[0];if(!file)return;
  try{if(file.size>2000000)throw new Error('Recording exceeds 2 MB.');await api.replay(JSON.parse(await file.text()));}finally{event.target.value='';}
});
setInterval(()=>{const s=game().__dmReplay?.status;if(s)$('replay-state').textContent=replayError||JSON.stringify(s,null,2);},250);

$('movement-compare').onclick=()=>replayAction(async api=>{
 const token=launchToken,preset=$('movement').value;
 const response=await fetch(`./movement/${preset}.json`);
 if(!response.ok)throw new Error('Movement comparison recording could not be loaded.');
 const recording=await response.json();
 if(token!==launchToken||game().__dmReplay!==api)return false;
 await api.replay(recording);
});

$('movement-free').onclick=()=>{stop('Free play with selected movement preset.');game().__dmReplay?.cancel();focusGame();};
