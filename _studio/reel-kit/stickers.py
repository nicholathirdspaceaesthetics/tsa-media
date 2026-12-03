import json
# fine single-weight line work, viewBox 0 0 120 120, stroke only
S={
"thought":'<path d="M28 62c-10 0-16-8-13-16 2-7 10-10 16-7 2-10 12-16 22-13 7-8 21-8 27 1 10-3 21 4 20 15 9 2 13 12 8 20-4 7-12 9-19 6-4 8-14 11-22 6-8 6-20 5-25-2-5 3-11 2-14-1"/><circle cx="30" cy="80" r="5"/><circle cx="20" cy="95" r="3"/>',
"bubble":'<path d="M22 30h76c5 0 8 3 8 8v34c0 5-3 8-8 8H52L34 96l4-16H22c-5 0-8-3-8-8V38c0-5 3-8 8-8z"/>',
"arrow":'<path d="M18 88c18-34 46-52 82-56"/><path d="M84 22l17 10-12 15"/>',
"underline":'<path d="M12 70c22-6 46-8 70-6 10 1 20 3 28 6"/><path d="M24 82c20-4 40-5 60-3"/>',
"circle":'<path d="M92 34C80 20 50 18 32 30 14 42 14 70 30 84c18 15 52 14 66-4 12-15 8-38-8-50-10-7-24-9-36-6"/>',
"sparkle":'<path d="M60 14c3 24 10 33 34 36-24 3-31 12-34 36-3-24-10-33-34-36 24-3 31-12 34-36z"/><path d="M96 78c1 8 4 11 12 12-8 1-11 4-12 12-1-8-4-11-12-12 8-1 11-4 12-12z"/>',
"heart":'<path d="M60 96C30 76 16 60 18 42c2-14 18-22 30-14 6 4 10 10 12 16 2-6 6-12 12-16 12-8 28 0 30 14 2 18-12 34-42 54z"/>',
"light":'<circle cx="60" cy="60" r="16"/><path d="M60 22v12M60 86v12M22 60h12M86 60h12M33 33l9 9M78 78l9 9M87 33l-9 9M42 78l-9 9"/>',
"drop":'<path d="M60 16C48 38 34 52 34 72a26 26 0 0 0 52 0c0-20-14-34-26-56z"/><path d="M48 76c1 7 6 12 13 13"/>',
"sprig":'<path d="M30 100C46 72 62 46 92 20"/><path d="M48 70c-14-2-22 6-24 16 12 2 22-4 24-16zM62 50c-4-14 2-24 14-28 4 12-2 24-14 28zM66 46c12-6 24-2 28 8-12 6-24 2-28-8z"/>',
"thinking":'<circle cx="56" cy="56" r="38"/><path d="M40 40c4-3 9-3 13-1M63 37c4-1 9 0 12 3"/><circle cx="48" cy="50" r="2.5"/><circle cx="70" cy="48" r="2.5"/><path d="M48 72c5 1 11 0 16-3"/><path d="M58 96c4-6 10-10 18-10 6 0 10 4 10 9M76 86c0-6 4-10 9-10"/>',
"wow":'<circle cx="60" cy="60" r="38"/><circle cx="46" cy="50" r="3"/><circle cx="74" cy="50" r="3"/><ellipse cx="60" cy="76" rx="7" ry="9"/>',
"smile":'<circle cx="60" cy="60" r="38"/><path d="M42 52c3-4 8-4 11 0M67 52c3-4 8-4 11 0"/><path d="M42 70c9 12 27 12 36 0"/>',
"sideeye":'<circle cx="60" cy="60" r="38"/><path d="M40 50c4 4 12 4 16 0M64 50c4 4 12 4 16 0"/><circle cx="53" cy="52" r="2.5"/><circle cx="77" cy="52" r="2.5"/><path d="M48 74c6 2 14 1 20-2"/><path d="M40 40l14-2M66 37l13 2"/>',
"question":'<path d="M44 40c0-12 10-20 20-20s18 8 18 18c0 14-20 16-20 32"/><circle cx="62" cy="92" r="2.5"/>',
"bracket":'<path d="M30 20c-8 0-12 4-12 12v20c0 6-4 8-8 8 4 0 8 2 8 8v20c0 8 4 12 12 12M90 20c8 0 12 4 12 12v20c0 6 4 8 8 8-4 0-8 2-8 8v20c0 8-4 12-12 12"/>',
}
NAMES={"thought":"Thought cloud","bubble":"Speech bubble","arrow":"Arrow","underline":"Underline","circle":"Circle","sparkle":"Sparkle","heart":"Heart","light":"Light","drop":"Drop","sprig":"Sprig","thinking":"Thinking","wow":"Wow","smile":"Smile","sideeye":"Side eye","question":"Question","bracket":"Brackets"}
def svg(k,col="#FBF8F3",w=2.2):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" fill="none" stroke="{col}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round">{S[k]}</svg>'
for k in S: open(f"st/{k}.svg","w").write(svg(k))
json.dump({k:{"name":NAMES[k],"d":S[k]} for k in S},open("stickers.json","w"))
cells="".join(f'<div style="display:flex;flex-direction:column;align-items:center;gap:6px;color:#FBF8F3;font:12px Poppins,sans-serif"><div style="width:110px;height:110px">{svg(k)}</div>{NAMES[k]}</div>' for k in S)
open("sheet.html","w").write(f'<body style="margin:0;background:#5F4325;padding:24px"><div style="display:grid;grid-template-columns:repeat(8,130px);gap:18px">{cells}</div></body>')
