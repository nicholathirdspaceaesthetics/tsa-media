import json
html='''<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent}
FXCSS
.stage{width:540px;border-radius:0;background:transparent}
.fx,.fx path,.fx *{animation-play-state:paused!important}
#cover{position:absolute;inset:0;background:#1E1209;opacity:0}
</style></head><body>
<div class="stage" id="stage"><img class="media" id="media" alt=""><div class="fxl" id="layer"></div><div id="cover"></div></div>
<script>const STICKERS=STJSON;const ICONS=ICJSON;
FXJS
let TL=null, live={};
function setup(tl){TL=tl;const m=document.getElementById('media');if(tl.transparent){m.remove();}else{m.src=tl.image;} return new Promise(r=>{if(tl.transparent)return r(1);m.onload=()=>r(1);if(m.complete)r(1);});}
function frame(t){
  const m=document.getElementById('media');
  if(m){let s=1.02+0.08*(t/TL.duration);
    (TL.fx||[]).filter(e=>e.k==='punch'&&t>=e.start&&t<e.end).forEach(e=>{const a=Math.min(1,(t-e.start)/0.45),b=Math.min(1,(e.end-t)/0.45),k=Math.min(a,b),ease=k<.5?2*k*k:1-Math.pow(-2*k+2,2)/2;s*=1+0.16*ease;});
    m.style.transition='none';m.style.transform='scale('+s+') translate('+(-1.5*t/TL.duration)+'%,'+(-1*t/TL.duration)+'%)';}
  (TL.fx||[]).forEach((e,i)=>{if(e.k==='punch')return;const on=t>=e.start&&t<e.end;
    if(on&&!live[i]){const el=FX.node(e);if(el){document.getElementById('layer').appendChild(el);live[i]=el;}}
    if(!on&&live[i]){live[i].remove();delete live[i];}
    if(on&&live[i]){const lt=(t-e.start)*1000,out=e.end-t;live[i].getAnimations({subtree:true}).forEach(a=>{a.pause();a.currentTime=lt;});live[i].style.opacity=out<0.3?String(out/0.3):'1';}
  });
  const c=document.getElementById('cover');let o=0;
  if(TL.fadeIn&&t<TL.fadeIn)o=1-t/TL.fadeIn; if(TL.fadeOut&&t>TL.duration-TL.fadeOut)o=(t-(TL.duration-TL.fadeOut))/TL.fadeOut; c.style.opacity=o;
}
</script></body></html>'''
html=html.replace('FXCSS',open('fx.css').read()).replace('STJSON',json.dumps(json.load(open('stickers.json')))).replace('ICJSON',open('icons.json').read()).replace('FXJS',open('fx.js').read())
open('render.html','w').write(html)
