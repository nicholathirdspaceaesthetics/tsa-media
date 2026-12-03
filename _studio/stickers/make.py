C='#5F4325'; B='#A97A4A'; CR='#FBF8F3'; SA='#EBD9BF'; RO='#D9A68A'
def svg(body): return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">{body}</svg>'
sw=lambda w=7,col=None:f'fill="none" stroke="{col or C}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"'
st=sw()
stB=sw(7,B)
face=f'<circle cx="100" cy="100" r="78" fill="{SA}" stroke="{C}" stroke-width="7"/>'
eye=lambda x,y,r=8:f'<circle cx="{x}" cy="{y}" r="{r}" fill="{C}"/>'
S={}
# thought & speech
S['thought-cloud']=f'<path d="M58 118c-22 0-34-16-30-32 4-15 20-22 34-17 4-20 26-30 44-22 12-14 38-12 46 6 20-2 34 14 30 32-2 12-12 20-24 20-6 14-24 20-38 12-12 10-32 10-44 0-6 2-12 2-18 1z" fill="{CR}" stroke="{C}" stroke-width="6" stroke-linejoin="round"/><circle cx="52" cy="146" r="11" fill="{CR}" stroke="{C}" stroke-width="6"/><circle cx="34" cy="172" r="6" fill="{CR}" stroke="{C}" stroke-width="5"/>'
S['speech-bubble']=f'<path d="M40 40h120a18 18 0 0 1 18 18v58a18 18 0 0 1-18 18H92l-34 28 6-28H40a18 18 0 0 1-18-18V58a18 18 0 0 1 18-18z" fill="{CR}" stroke="{C}" stroke-width="6" stroke-linejoin="round"/>'
S['idea-bulb']=f'<path d="M100 36c-28 0-46 21-46 45 0 18 10 28 18 37 5 6 7 12 7 20h42c0-8 2-14 7-20 8-9 18-19 18-37 0-24-18-45-46-45z" fill="{SA}" stroke="{C}" stroke-width="7" stroke-linejoin="round"/><path d="M80 152h40M84 168h32" {st}/><path d="M100 14v8M154 34l-6 6M46 34l6 6M176 82h-8M24 82h8" {stB}/>'
# editorial markers
S['arrow-curve']=f'<path d="M34 156c10-56 52-96 116-104" {st}/><path d="M124 36l28 16-20 26" {st}/>'
S['arrow-straight']=f'<path d="M30 100h132" {st}/><path d="M134 72l30 28-30 28" {st}/>'
S['underline-swoosh']=f'<path d="M20 112c40-12 100-16 162-6" {sw(9,B)}/><path d="M40 134c34-8 80-10 120-4" {sw(6,B)}/>'
S['circle-scribble']=f'<path d="M150 60c-20-24-82-26-108 2-24 26-14 70 26 84 40 14 92 2 102-34 8-26-10-50-42-58-22-6-50-2-66 6" {sw(6)}/>'
S['margin-bracket']=f'<path d="M120 30c-24 0-28 10-28 30v22c0 10-6 18-18 18 12 0 18 8 18 18v22c0 20 4 30 28 30" {st}/>'
S['asterisk']=f'<path d="M100 40v120M48 70l104 60M152 70L48 130" {sw(9,B)}/>'
S['highlight-swipe']=f'<path d="M24 118c50-10 102-12 152-4l-4 26c-50-8-98-6-146 4z" fill="{RO}" opacity=".55"/>'
S['sparkles']=f'<path d="M86 30c4 30 14 40 44 44-30 4-40 14-44 44-4-30-14-40-44-44 30-4 40-14 44-44z" fill="{B}"/><path d="M146 110c2 16 8 22 24 24-16 2-22 8-24 24-2-16-8-22-24-24 16-2 22-8 24-24z" fill="{C}"/><path d="M58 128c2 11 6 15 17 17-11 2-15 6-17 17-2-11-6-15-17-17 11-2 15-6 17-17z" fill="{RO}"/>'
# faces
S['face-thinking']=face+eye(76,86)+eye(124,86)+f'<path d="M62 64c8-6 18-8 26-4M114 58c8-2 18 0 24 6" {sw(6)}/><path d="M84 126c10-2 22-2 34 2" {sw(6)}/><path d="M58 150c10-12 26-16 38-12 6 2 6 10 0 12l-16 6" fill="{SA}" stroke="{C}" stroke-width="6" stroke-linejoin="round"/>'
S['face-smile']=face+eye(76,88)+eye(124,88)+f'<path d="M66 118c18 24 50 24 68 0" {st}/><circle cx="58" cy="114" r="9" fill="{RO}" opacity=".6"/><circle cx="142" cy="114" r="9" fill="{RO}" opacity=".6"/>'
S['face-wow']=face+eye(76,84)+eye(124,84)+f'<ellipse cx="100" cy="128" rx="14" ry="18" fill="{C}"/><path d="M62 62l20 6M138 62l-20 6" {sw(6)}/>'
S['face-wink']=face+eye(124,88)+f'<path d="M64 90c6-6 16-6 22 0" {sw(6)}/><path d="M70 120c14 18 44 20 60 2" {st}/>'
S['face-laugh']=face+f'<path d="M64 88l14-8-14-8M136 88l-14-8 14-8" {sw(6)}/><path d="M60 112h80c0 26-18 42-40 42s-40-16-40-42z" fill="{C}"/><path d="M76 136c14 8 34 8 48 0" stroke="{RO}" stroke-width="8" fill="none" stroke-linecap="round"/>'
S['face-side-eye']=face+f'<path d="M62 86h28M110 86h28" {sw(6)}/>'+eye(84,92,7)+eye(132,92,7)+f'<path d="M80 128h40" {st}/>'
S['face-calm']=face+f'<path d="M64 90c6 6 16 6 22 0M114 90c6 6 16 6 22 0" {sw(6)}/><path d="M78 122c12 10 32 10 44 0" {st}/>'
S['face-heart-eyes']=face+f'<path d="M76 100l-16-16a10 10 0 0 1 16-12 10 10 0 0 1 16 12z" fill="{RO}"/><path d="M124 100l-16-16a10 10 0 0 1 16-12 10 10 0 0 1 16 12z" fill="{RO}"/><path d="M68 120c16 22 48 22 64 0" {st}/>'
# small objects
S['heart']=f'<path d="M100 166C40 124 24 96 30 70c6-26 40-36 60-12l10 12 10-12c20-24 54-14 60 12 6 26-10 54-70 96z" fill="{RO}" stroke="{C}" stroke-width="6" stroke-linejoin="round"/>'
S['tick']=f'<circle cx="100" cy="100" r="74" fill="{SA}" stroke="{C}" stroke-width="7"/><path d="M64 102l24 24 50-54" {sw(10)}/>'
S['question']=f'<path d="M70 70c0-20 14-32 32-32s32 12 32 30c0 26-34 26-34 52" {sw(12)}/><circle cx="100" cy="160" r="9" fill="{C}"/>'
S['exclaim']=f'<path d="M100 36v86" {sw(14)}/><circle cx="100" cy="158" r="10" fill="{C}"/>'
S['clock']=f'<circle cx="100" cy="100" r="74" fill="{CR}" stroke="{C}" stroke-width="7"/><path d="M100 56v46l30 18" {st}/>'
S['droplet']=f'<path d="M100 26c26 40 54 70 54 100a54 54 0 0 1-108 0c0-30 28-60 54-100z" fill="{SA}" stroke="{C}" stroke-width="7" stroke-linejoin="round"/><path d="M76 128c0 14 8 24 20 28" {stB}/>'
S['light-rays']=f'<circle cx="100" cy="100" r="30" fill="{RO}" stroke="{C}" stroke-width="6"/><path d="M100 22v26M100 152v26M22 100h26M152 100h26M45 45l18 18M137 137l18 18M155 45l-18 18M63 137l-18 18" {stB}/>'
S['coffee']=f'<path d="M44 76h96v38c0 26-20 44-48 44s-48-18-48-44z" fill="{SA}" stroke="{C}" stroke-width="7" stroke-linejoin="round"/><path d="M140 90h10a18 18 0 0 1 0 36h-12" {st}/><path d="M74 30c-8 10 8 16 0 28M100 26c-8 10 8 16 0 28" {sw(5,B)}/>'
S['calendar']=f'<rect x="32" y="44" width="136" height="124" rx="16" fill="{CR}" stroke="{C}" stroke-width="7"/><path d="M32 82h136M66 30v28M134 30v28" {st}/><path d="M80 126l16 16 30-32" {sw(8,B)}/>'
# neutral social icons
S['icon-save']=f'<path d="M58 30h84v142l-42-30-42 30z" fill="{CR}" stroke="{C}" stroke-width="8" stroke-linejoin="round"/>'
S['icon-play']=f'<circle cx="100" cy="100" r="74" fill="{CR}" stroke="{C}" stroke-width="7"/><path d="M84 66l50 34-50 34z" fill="{C}"/>'
S['icon-message']=f'<path d="M100 34c-40 0-70 26-70 60 0 16 6 30 18 40l-8 32 34-16c8 3 17 4 26 4 40 0 70-26 70-60s-30-60-70-60z" fill="{CR}" stroke="{C}" stroke-width="8" stroke-linejoin="round"/>'
S['icon-send']=f'<path d="M24 96L174 30l-50 140-26-56z" fill="{CR}" stroke="{C}" stroke-width="8" stroke-linejoin="round"/><path d="M98 114l76-84" {st}/>'
import json
for k,v in S.items(): open(k+'.svg','w').write(svg(v))
cells=''.join(f'<figure><img src="{k}.svg"><figcaption>{k}</figcaption></figure>' for k in S)
open('sheet.html','w').write('<html><body style="margin:0;padding:24px;background:#fff;font:14px Arial;color:#5F4325"><div style="display:grid;grid-template-columns:repeat(8,150px);gap:16px">'+cells.replace('<figure>','<figure style="margin:0;text-align:center"><div style="background:#f3ece2;border-radius:12px;padding:8px">').replace('<figcaption>','</div><figcaption style="margin-top:4px;font-size:11px">').replace('<img ','<img style="width:120px;height:120px" ')+'</div></body></html>')
json.dump(sorted(S),open('index.json','w'),indent=1); print(len(S))
