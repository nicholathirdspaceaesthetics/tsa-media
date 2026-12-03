import json
s=open('src.html').read()
st=json.load(open('stickers.json'))
s=s.replace('/*FXCSS*/',open('fx.css').read()).replace('/*FXJS*/',open('fx.js').read()).replace('/*STICKERS*/',json.dumps(st)).replace('/*ICONS*/',open('icons.json').read()).replace('/*TRACKS*/',open('tracks.js').read() if __import__('os').path.exists('tracks.js') else '')
open('index.html','w').write(s)
