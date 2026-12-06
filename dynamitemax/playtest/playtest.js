const $=id=>document.getElementById(id),frame=$('game'),form=$('feedback');
let session=null,timer=null,generation=0;
const sample=(allowFailed=false)=>{
 const w=frame.contentWindow,d=w?.__dm,identity=w?.__dmReplay?.status;
 if(!d||(!allowFailed&&!d.ready)||!identity?.wasm)throw new Error('The game has not finished loading.');
 if(identity.mode!=='idle'||d.movementPreset!=='baseline')throw new Error('This session is not ordinary baseline free play.');
 return {ready:d.ready,version:d.version,wasmSha256:identity.wasm,renderer:d.renderer,playtest:structuredClone(d.playtest),throws:d.throws||0,frames:d.frames,simulationDroppedSeconds:d.simulationDroppedSeconds,errors:structuredClone(d.errors)};
};
function unload(){clearInterval(timer);timer=null;frame.src='about:blank';}
$('start').onclick=()=>{
 const previousDocument=frame.contentDocument;generation++;const token=generation;unload();session=null;form.reset();form.hidden=true;$('intro').hidden=true;$('playing').hidden=false;document.body.dataset.playing='true';$('finish').disabled=true;
 $('status').textContent='Opening the room...';$('download-status').textContent='';
 const mode=$('renderer').value;frame.src=`../?lab=replay${mode==='auto'?'':'&renderer='+encodeURIComponent(mode)}`;
 const targetUrl=frame.src,began=performance.now();timer=setInterval(()=>{
  if(token!==generation)return;
  try{if(frame.contentDocument===previousDocument||frame.contentWindow.location.href!==targetUrl)throw new Error('Waiting for the new game document.');const initial=sample();session={id:crypto.randomUUID(),startedAt:new Date().toISOString(),startClock:performance.now(),document:frame.contentWindow.document,initial};clearInterval(timer);timer=null;$('finish').disabled=false;$('status').textContent='Explore freely. Finish whenever you are ready.';frame.contentWindow.focus();}
  catch(error){if(performance.now()-began>20000){unload();$('playing').hidden=true;delete document.body.dataset.playing;$('intro').hidden=false;$('status').textContent='The room could not start. Try compatibility mode or return to the game.';}}
 },100);
};
$('finish').onclick=()=>{
 try{
  if(!session)throw new Error('Start the game before giving feedback.');
  if(frame.contentWindow.document!==session.document)throw new Error('The game was reloaded. Discard this session and start again.');
  const final=sample(true);if(final.wasmSha256!==session.initial.wasmSha256||final.version!==session.initial.version)throw new Error('The game build changed. Start a new session.');
  session.final=final;session.finishedAt=new Date().toISOString();session.elapsedSeconds=(performance.now()-session.startClock)/1000;
  unload();$('playing').hidden=true;delete document.body.dataset.playing;form.hidden=false;$('status').textContent='Session captured. Your answers stay here until you download them.';form.querySelector('select').focus();
 }catch(error){$('status').textContent=error.message;}
};
form.onsubmit=event=>{
 event.preventDefault();if(!session?.final||!form.reportValidity())return;
 const answers=Object.fromEntries(new FormData(form));
 if(Object.values(answers).some(v=>!v.trim())){$('download-status').textContent='Please answer each question before downloading.';return;}
 const automated=navigator.webdriver===true||answers.participant==='automated';
 const report={schema:1,kind:'dynamite-max-playtest',sessionId:session.id,completion:session.final.ready?'finished-by-player':'runtime-failed',startedAt:session.startedAt,finishedAt:session.finishedAt,elapsedSeconds:session.elapsedSeconds,participantEvidence:automated?'automated-test':'self-reported-person',webdriverDetected:navigator.webdriver===true,answers,initial:session.initial,final:session.final,humanEnjoymentGatePassed:false,physicalHardwareQualified:false,limitations:['Answers are self-reported and require human review.','Sampled route counters are observations, not proof of intent or distinct solutions.','Elapsed time is wall time while the room was open, not verified active play.','No report is uploaded automatically.']};
 const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));const link=document.createElement('a');link.href=url;link.download=`dynamite-playtest-${session.id}.json`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
 $('download-status').textContent='Report downloaded. Nothing was uploaded. Share the file only if you choose.';
};
function restart(){generation++;unload();session=null;form.reset();form.hidden=true;$('playing').hidden=true;delete document.body.dataset.playing;$('intro').hidden=false;$('finish').disabled=true;$('status').textContent='Ready for a new session. Previous answers have been cleared.';}
$('again').onclick=restart;$('discard').onclick=restart;
window.addEventListener('pagehide',()=>{generation++;unload();});
