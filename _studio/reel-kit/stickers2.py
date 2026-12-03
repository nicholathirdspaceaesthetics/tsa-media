import json, math, random
random.seed(7)
def wob(points, closed=False, j=1.1):
    # smooth hand-drawn path through points with slight jitter (Catmull-Rom -> Bezier)
    P=[(x+random.uniform(-j,j), y+random.uniform(-j,j)) for x,y in points]
    if closed: P=P+P[:3]
    d=f"M{P[0][0]:.1f} {P[0][1]:.1f}" if not closed else f"M{P[1][0]:.1f} {P[1][1]:.1f}"
    rng=range(0,len(P)-3) if closed else range(-1,len(P)-2)
    for i in rng:
        p0=P[max(i,0)];p1=P[i+1];p2=P[i+2];p3=P[min(i+3,len(P)-1)]
        c1=(p1[0]+(p2[0]-p0[0])/6,p1[1]+(p2[1]-p0[1])/6);c2=(p2[0]-(p3[0]-p1[0])/6,p2[1]-(p3[1]-p1[1])/6)
        d+=f"C{c1[0]:.1f} {c1[1]:.1f} {c2[0]:.1f} {c2[1]:.1f} {p2[0]:.1f} {p2[1]:.1f}"
    return f'<path d="{d}"/>'
def circ(cx,cy,r,n=12,start=0,sweep=360,j=1.0):
    return [(cx+r*math.cos(math.radians(start+sweep*i/n)),cy+r*math.sin(math.radians(start+sweep*i/n))) for i in range(n+1)]
def heart(cx,cy,s,rot=0):
    pts=[]
    for i in range(0,33):
        t=math.pi*2*i/32
        x=16*math.sin(t)**3; y=-(13*math.cos(t)-5*math.cos(2*t)-2*math.cos(3*t)-math.cos(4*t))
        a=math.radians(rot); xr=x*math.cos(a)-y*math.sin(a); yr=x*math.sin(a)+y*math.cos(a)
        pts.append((cx+xr*s,cy+yr*s))
    return pts
def star4(cx,cy,r):
    return f'<path d="M{cx} {cy-r}Q{cx+r*.12} {cy-r*.12} {cx+r} {cy}Q{cx+r*.12} {cy+r*.12} {cx} {cy+r}Q{cx-r*.12} {cy+r*.12} {cx-r} {cy}Q{cx-r*.12} {cy-r*.12} {cx} {cy-r}z"/>'
def star5(cx,cy,r,rot=0):
    pts=[]
    for i in range(11):
        a=math.radians(-90+rot+36*i); rr=r if i%2==0 else r*.42
        pts.append((cx+rr*math.cos(a),cy+rr*math.sin(a)))
    return '<path d="M'+' L'.join(f'{x:.1f} {y:.1f}' for x,y in pts)+'"/>'
D={}
D['heartline']=("Heart line", wob([(6,72),(26,71),(44,70),(54,66)],j=.6)+wob(heart(60,56,0.62),closed=True,j=.4)+wob([(66,66),(78,70),(96,71),(114,70)],j=.6))
D['burst']=("Burst", wob([(24,14),(18,40)],j=.5)+wob([(64,34),(40,58)],j=.5)+wob([(82,80),(48,82)],j=.5))
D['hearts']=("Two hearts", wob(heart(46,66,1.2,-8),closed=True,j=.6)+wob(heart(84,38,.8,14),closed=True,j=.5))
D['arch']=("Arch", wob(circ(60,92,46,14,180,180),j=.7)+wob(circ(60,92,34,12,180,180),j=.7)+wob(circ(60,92,22,10,180,180),j=.6)+wob([(14,92),(14,104)],j=.3)+wob([(106,92),(106,104)],j=.3)+wob([(26,92),(26,104)],j=.3)+wob([(94,92),(94,104)],j=.3)+wob([(38,92),(38,104)],j=.3)+wob([(82,92),(82,104)],j=.3))
D['heartbubble']=("Heart bubble", wob(circ(62,54,40,16,120,330),j=.8)+wob([(38,85),(26,104),(48,92)],j=.6)+wob(heart(62,54,1.15),closed=True,j=.5))
D['blob']=("Blob", wob([(30,30),(60,20),(92,26),(102,52),(88,86),(56,100),(30,92),(18,60)],closed=True,j=2))
D['sparkles']=("Sparkles", star4(40,40,16)+star4(80,64,12)+star4(46,86,9)+'<circle cx="92" cy="30" r="1.6"/><circle cx="22" cy="70" r="1.4"/><circle cx="96" cy="94" r="1.4"/>')
D['rays']=("Rays", ''.join(wob([(60+44*math.cos(math.radians(a)),96+44*math.sin(math.radians(a))),(60+78*math.cos(math.radians(a)),96+78*math.sin(math.radians(a)))],j=.6) for a in range(-160,-10,25)))
D['sun']=("Sun", wob(circ(60,60,18,14),closed=False,j=.6)+''.join(wob([(60+28*math.cos(math.radians(a)),60+28*math.sin(math.radians(a))),(60+44*math.cos(math.radians(a)),60+44*math.sin(math.radians(a)))],j=.5) for a in range(0,360,30)))
D['stars']=("Stars", star5(42,44,22,-6)+star5(86,70,16,10)+star5(46,94,11,4)+star5(90,24,8,0))
D['swoosh']=("Arrow", wob([(14,96),(40,76),(70,58),(104,46)],j=.5)+wob([(90,34),(105,46),(92,60)],j=.4))
D['underline']=("Underline", wob([(10,70),(40,64),(80,63),(112,66)],j=.6)+wob([(22,82),(56,77),(96,78)],j=.6))
D['circle']=("Circle", wob(circ(60,60,44,16,200,390),j=1.4))
D['heart']=("Heart", wob(heart(60,62,1.9),closed=True,j=.8))
json.dump({k:{"name":v[0],"d":v[1]} for k,v in D.items()},open('stickers.json','w'))
# clean icons, monoline, heavier stroke
I={
'calendar':("Calendar", '<rect x="16" y="26" width="64" height="58" rx="7"/><path d="M16 42h64M30 18v14M48 18v14M66 18v14M28 54h8M44 54h8M60 54h8M28 68h8M44 68h8"/><circle cx="82" cy="78" r="24" fill="currentFill"/><path d="M82 64v14l10 6"/>'),
'pin':("Location", '<path d="M60 96C42 74 32 60 32 46a28 28 0 0 1 56 0c0 14-10 28-28 50z"/><circle cx="60" cy="46" r="8" fill="currentStroke"/><path d="M42 94c-8 2-12 5-12 8 0 6 14 10 30 10s30-4 30-10c0-3-4-6-12-8"/>'),
'clock':("Clock", '<circle cx="60" cy="60" r="38"/><path d="M60 38v24l14 10"/>'),
'phone':("Phone", '<rect x="36" y="14" width="48" height="92" rx="10"/><path d="M54 94h12"/>'),
'message':("Message", '<path d="M24 30h72a8 8 0 0 1 8 8v38a8 8 0 0 1-8 8H56L38 100V84H24a8 8 0 0 1-8-8V38a8 8 0 0 1 8-8z"/><path d="M38 52h44M38 66h28"/>'),
'gift':("Gift", '<rect x="20" y="46" width="80" height="20" rx="3"/><path d="M26 66v34h68V66M60 46v54M60 46c-8-16-30-20-30-6 0 8 18 6 30 6zM60 46c8-16 30-20 30-6 0 8-18 6-30 6z"/>'),
'drop':("Drop", '<path d="M60 16C48 38 34 52 34 72a26 26 0 0 0 52 0c0-20-14-34-26-56z"/>'),
'sparkle':("Sparkle", '<path d="M60 16c3 26 12 35 38 38-26 3-35 12-38 38-3-26-12-35-38-38 26-3 35-12 38-38z"/>'),
}
json.dump({k:{"name":v[0],"d":v[1]} for k,v in I.items()},open('icons.json','w'))
def sv(d,col,w,fill='none'):
    d=d.replace('fill="currentFill"',f'fill="{fill}"').replace('fill="currentStroke"',f'fill="{col}"')
    return f'<svg viewBox="0 0 120 120" fill="none" stroke="{col}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round">{d}</svg>'
c1="".join(f'<div style="display:flex;flex-direction:column;align-items:center;gap:6px;color:#FBF8F3;font:12px Poppins"><div style="width:110px;height:110px">{sv(v[1],"#FBF8F3",2.4)}</div>{v[0]}</div>' for v in D.values())
c2="".join(f'<div style="display:flex;flex-direction:column;align-items:center;gap:6px;color:#5F4325;font:12px Poppins"><div style="width:110px;height:110px;background:#E3D2BA;border-radius:14px;padding:18px;box-sizing:border-box">{sv(v[1],"#5F4325",5.5,"#E3D2BA")}</div>{v[0]}</div>' for v in I.values())
open('sheet2.html','w').write(f'<body style="margin:0;background:#8A6A4E;padding:24px;display:grid;gap:24px"><div style="display:grid;grid-template-columns:repeat(7,130px);gap:16px">{c1}</div><div style="display:grid;grid-template-columns:repeat(8,130px);gap:16px;background:#F3ECE2;padding:16px;border-radius:16px">{c2}</div></body>')
