// usage: node render.js timeline.json outdir  -> outdir/f00001.jpg (or .png when transparent)
const {chromium}=require('playwright');const fs=require('fs');const path=require('path');
(async()=>{const tl=JSON.parse(fs.readFileSync(process.argv[2]));const out=process.argv[3];fs.mkdirSync(out,{recursive:true});
const b=await chromium.launch();const p=await b.newPage({viewport:{width:540,height:960},deviceScaleFactor:2});
await p.goto('file://'+path.resolve(__dirname,'render.html'));await p.evaluate(t=>setup(t),tl);await p.waitForTimeout(400);
const fps=30,n=Math.round(tl.duration*fps);
for(let i=0;i<n;i++){await p.evaluate(t=>frame(t),i/fps);const f=path.join(out,'f'+String(i+1).padStart(5,'0')+(tl.transparent?'.png':'.jpg'));
 await p.screenshot(tl.transparent?{path:f,omitBackground:true}:{path:f,type:'jpeg',quality:92});}
await b.close();console.log('frames',n)})();
