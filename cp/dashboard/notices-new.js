function noticeEmoji(s){
const t=' '+String(s||'').toLowerCase()+' ';
const R=[['⚠️',/\b(urgent|important|essential|must|do not|don't)\b/],['✅',/\b(complete|completed|done|confirm|confirmed|tick|check|checked)\b/],['🎁',/\b(referral|referrals|refer|gift|giveaway)\b/],['🏷️',/(\$|\b(price|prices|offer|offers|sale|discount|black friday)\b)/],['🧦',/\b(product|products|retail|merch|merchandise|socks|grip socks)\b/],['🛍️',/\b(collect|pick up|pickup)\b/],['💳',/\b(paid|payment|payments|prepaid)\b/],['📦',/\b(order|orders|delivery|arrived|received|stock)\b/],['📅',/\b(roster|schedule|shift|shifts|leave|holiday|holidays|closed|christmas|public holiday)\b/],['🧘',/\b(class|classes|reformer|chair|springboard|instructor|instructors|teach|teaching|cover)\b/],['🎉',/\b(milestone|milestones|celebrate|birthday|congratulations|welcome)\b/],['🗓️',/\b(book|booking|bookings|appointment|consult|intro)\b/],['🧽',/\b(clean|cleaning|tidy|laundry|towels|room)\b/],['📣',/\b(share|like|tag|instagram|facebook|post|social)\b/],['👤',/\b(member|members|client|clients)\b/],['👥',/\b(staff|team)\b/],['📘',/\b(training|policy|hr|waiver|education|workshop)\b/]];
for(const [e,re] of R)if(re.test(t))return e;
return '';
}
function noticeParts(n){
const strip=s=>s.replace(/^\s*(\d+[.)]|[-•*–])\s+/,'').trim();
let head=String(n.title||'').trim();
let lines=String(n.details||'').split(/\r?\n/);
const hl=head.split(/\r?\n/);head=hl[0].trim();if(hl.length>1)lines=hl.slice(1).concat(lines);
if(head.length>110){const m=head.match(/^(.+?[.!?])\s+(\S.*)$/);if(m){head=m[1];lines.unshift(m[2])}}
const out=[];
lines.forEach(l=>{
l=l.trim();if(!l)return;
l.split(/\s+(?=\d+[.)]\s)/).forEach(p=>{
p=strip(p);if(!p)return;
if(p.length>140){p.split(/(?<=[.!?](?:\*\*)?)\s+(?=[A-Z0-9"'(*])/).forEach(x=>{x=strip(x);if(x)out.push(x)})}
else out.push(p);
});
});
return {head:strip(head)||head,bullets:out};
}
function noticeText(s){
const d=$('span',{});
String(s).split(/(\*\*[^*]+\*\*)/).forEach(p=>{if(/^\*\*[^*]+\*\*$/.test(p))d.append($('strong',{},p.slice(2,-2)));else if(p)d.append(document.createTextNode(p))});
return d;
}
function noticesBoard(){
const today=todayAEST();
const list=C('i_notices').filter(n=>!n.until||n.until>=today);
const mgr=isMgr();
const box=$('div',{class:'card wide',id:'notices',style:'background:#fff;border:1px solid #D3E2F3;border-radius:14px;padding:14px 16px'});
box.append($('div',{style:'font-weight:700;font-size:16px;letter-spacing:.06em;text-transform:uppercase;color:#3E5F86;margin-bottom:8px'},'Notice board'));
const wrap=$('div',{style:'display:grid;gap:8px'});
list.forEach(n=>{
const isNew=Date.now()-n.created<3*864e5;
const p=noticeParts(n),he=noticeEmoji(p.head);
const card=$('div',{style:'background:'+(isNew?'#E1ECF8':'#F2F7FC')+';border:1px solid '+(isNew?'#BBD2EE':'#D3E2F3')+';border-left:4px solid '+(isNew?'#3F6FAE':'#87BEC3')+';border-radius:10px;padding:10px 12px;color:#2E3B42'},
$('div',{style:'display:flex;gap:8px;align-items:flex-start'},
$('div',{style:'flex:1;min-width:0;font-weight:600;font-size:15px;line-height:1.35;color:#2F4A6B'},he?he+' ':'',noticeText(p.head)),
isNew?$('span',{style:'flex:none;background:#5C8CC9;color:#fff;font-size:11px;font-weight:600;border-radius:999px;padding:2px 8px;margin-top:1px'},'New'):null),
p.bullets.length?$('div',{style:'margin-top:6px;display:grid;gap:3px'},p.bullets.map(b=>{const e=noticeEmoji(b);return $('div',{style:'display:flex;gap:4px;font-weight:500;font-size:14px;line-height:1.4'},$('span',{style:'flex:none;width:20px;text-align:center'},e||'•'),$('span',{style:'flex:1;min-width:0;overflow-wrap:anywhere'},noticeText(b)))})):null,
$('div',{style:'font-size:12px;font-weight:500;color:#56676E;margin-top:6px'},'Posted '+fmtShort(new Date(n.created+10*3600e3).toISOString().slice(0,10))+(n.by?' by '+n.by:'')+(n.until?'. Showing until '+fmtShort(n.until):'')),
mgr?$('button',{class:'ghost',style:'margin-top:6px',onclick:()=>{if(confirm('Take this notice down?'))content({kind:'notices',action:'delete',id:n.id})}},'Take down'):null);
wrap.append(card);
});
box.append(wrap);
if(!list.length)box.append($('div',{style:'font-size:14px;font-weight:500;color:#56676E'},mgr?'No notices up. Post one and every instructor sees it here, at the top of every tab.':'No notices right now.'));
if(!mgr){const sel=$('select',{style:'margin-left:6px'},$('option',{value:''},'Choose your name'),MGRS.map(n=>$('option',{value:n},n)));sel.addEventListener('change',()=>{if(sel.value){setWho(sel.value);render()}});box.append($('div',{style:'margin-top:10px;font-size:13px'},'Nichola, Tyson, Anna or Simone: to post an update, choose your name ',sel))}
if(mgr){
const ti=$('input',{type:'text',maxlength:'140',placeholder:'Headline, e.g. Studio closed Christmas Day',style:'width:100%;font-weight:700'});
const dt=$('textarea',{maxlength:'1000',rows:'2',placeholder:'Details (optional)',style:'width:100%'});
const un=$('input',{type:'date',title:'Hide after this day (optional)'});
box.append($('details',{style:'margin-top:8px'},$('summary',{style:'cursor:pointer;font-weight:700;color:#3E5F86;font-size:15px'},'+ Post an update'),
$('div',{style:'display:grid;gap:6px;margin-top:8px'},ti,dt,$('label',{style:'font-size:13px'},'Show until (optional) ',un),
$('button',{style:'background:#5C8CC9;color:#fff;font-weight:700;border:0;border-radius:8px;padding:8px 14px;justify-self:start',onclick:()=>{if(!ti.value.trim()){alert('Add a headline');return}content({kind:'notices',action:'add',title:ti.value,details:dt.value,until:un.value})}},'Post notice'))));
}
return box;
}
