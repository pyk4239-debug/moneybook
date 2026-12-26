import { useState, useEffect, useRef } from "react";
import { initializeApp } from "firebase/app";
import { getFirestore, collection, onSnapshot, addDoc, updateDoc, deleteDoc, setDoc, doc, query, orderBy } from "firebase/firestore";

const firebaseConfig = {
  apiKey: "AIzaSyDu46TGSkqSeDrsBs3UHOMNJX03L-_V-Po",
  authDomain: "moneybook-49125.firebaseapp.com",
  projectId: "moneybook-49125",
  storageBucket: "moneybook-49125.firebasestorage.app",
  messagingSenderId: "682103053596",
  appId: "1:682103053596:web:e5302450d3472e59772ed9"
};
const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp);

const DEFAULT_EXP = ["식비","교통비","쇼핑","의료","문화·여가","통신","교육","주거·관리비","기타"];
const DEFAULT_INC = ["급여","부업","이자","기타수입"];
const TARGETS     = ["개인","가족","회사","기타"];
const EXP_TYPES   = ["카드","현금","은행"];
const INC_TYPES   = ["은행입금","현금수입"];
const FX_FEE      = 0.00198; // 해외 결제 수수료 0.198%
// 카드사/국제브랜드가 매매기준율에 얹는 자체 마진 - 실제 명세서와 비교해서 파악된 값
// CAD: 2026.7 실측 7건 평균 +2.14%(범위 1.3~2.5%) → 2.2% 반영 (마스터카드 기준, 비자는 마진 다를 수 있음)
const FX_MARGIN = { CAD: 1.022 };

const APP_VERSION = "v2.13.0 (2026-09-12)";

// 결제일(YYYY-MM-DD) 문자열 조립: 결제월 + 일(며칠) → 그 달 마지막 날 보정
// 고정비 후보 자동 추천: 최근 3개월 중 2개월 이상 반복된 비슷한 이름의 지출
function coreName(s){ return (s||"").replace(/\d+\s*[년월]/g,"").replace(/[^\p{L}]/gu,"").toLowerCase(); }
function computeFixedCandidates(records, exclude, today){
  const y=today.getFullYear(), m=today.getMonth();
  const mk=(yy,mm)=>{const d=new Date(yy,mm,1);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;};
  const cur=mk(y,m);
  const prev=[mk(y,m-1),mk(y,m-2),mk(y,m-3)];
  const groups={};
  records.forEach(r=>{
    if(r.mode!=="expense"||r.foreignCurrency||!r.date) return;
    if(!prev.includes(r.date.slice(0,7))) return;
    const core=coreName(r.memo);
    if(core.length<2||exclude.includes(core)) return;
    (groups[core]=groups[core]||[]).push(r);
  });
  const curCores=records.filter(r=>r.mode==="expense"&&r.date&&r.date.startsWith(cur)).map(r=>coreName(r.memo));
  const out=[];
  Object.entries(groups).forEach(([core,list])=>{
    const months=new Set(list.map(r=>r.date.slice(0,7)));
    if(months.size<2) return;
    const latest=[...list].sort((a,b)=>a.date<b.date?1:a.date>b.date?-1:(b.createdAt||0)-(a.createdAt||0))[0];
    const done=curCores.some(c=>c.length>=2&&(c===core||c.includes(core)||core.includes(c)));
    out.push({core,name:latest.memo,type:latest.type,category:latest.category,target:latest.target,amount:Number(latest.amount||0),day:Number(latest.date.slice(8,10)),lastDate:latest.date,done});
  });
  return out.sort((a,b)=>a.day-b.day);
}

function todayStr(){ const n=new Date(); return `${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,"0")}-${String(n.getDate()).padStart(2,"0")}`; }
function todayLabel(){ const n=new Date(); const w=["일","월","화","수","목","금","토"][n.getDay()]; return `${n.getMonth()+1}월 ${n.getDate()}일 (${w})`; }

function buildPayDate(monthStr, day){
  if(!monthStr) return "";
  const [y,m] = monthStr.split("-").map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const d = Math.min(Number(day)||25, lastDay);
  return `${monthStr}-${String(d).padStart(2,"0")}`;
}
// 카드 결제일 자동 계산: 구매일 + 익월/익익월 + 결제일(매달 며칠) → 실제 결제일
function computePayDate(purchaseDateStr, nextMonth, payDay){
  if(!purchaseDateStr) return "";
  const d = new Date(purchaseDateStr+"T00:00:00");
  let m = d.getMonth() + (nextMonth?1:2);
  let y = d.getFullYear();
  while(m>11){ m-=12; y+=1; }
  const lastDay = new Date(y, m+1, 0).getDate(); // 그 달의 마지막 날 (2월 등 짧은 달 보정)
  const day = Math.min(Number(payDay)||25, lastDay);
  return `${y}-${String(m+1).padStart(2,"0")}-${String(day).padStart(2,"0")}`;
}

const fmt   = n => n==null?"":Number(n).toLocaleString("ko-KR")+"원";
const fmtM = n => { if(n==null)return""; const neg=n<0?"-":"", a=Math.abs(n); if(a<10000) return neg+a.toLocaleString("ko-KR")+"원"; const man=Math.round(a/10000); if(man>=10000){ const eok=Math.floor(man/10000), r=man%10000; return neg+eok+"억"+(r?r.toLocaleString("ko-KR")+"만":"")+"원"; } return neg+man.toLocaleString("ko-KR")+"만원"; };
const fmtD  = d => { if(!d)return""; const[,m,v]=d.split("-"); return`${m}/${v}`; };
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
};

async function fetchRate(currency) {
  try {
    const res = await fetch(`https://api.frankfurter.app/latest?from=${currency}&to=KRW`);
    const data = await res.json();
    return data.rates?.KRW || null;
  } catch {
    try {
      const res = await fetch(`https://open.er-api.com/v6/latest/${currency}`);
      const data = await res.json();
      return data.rates?.KRW || null;
    } catch { return null; }
  }
}

// 카드사 명세서(엑셀에서 복사한 탭구분 텍스트) 파싱: "08/10 <tab> 가맹점명 <tab> 96,043 ..." 형태
function parseStatementPaste(text){
  return text.split("\n").map(line=>{
    const cols = line.split("\t").map(s=>s.trim()).filter(s=>s!=="");
    if(cols.length<3) return null;
    let date=null, md=null;
    const ymd = cols[0].match(/^(\d{4})[.\-](\d{1,2})[.\-](\d{1,2})$/); // 2026.09.06 또는 2026-09-06
    const mdOnly = cols[0].match(/^(\d{1,2})\/(\d{1,2})$/); // 08/10
    if(ymd){
      date = `${ymd[1]}-${ymd[2].padStart(2,"0")}-${ymd[3].padStart(2,"0")}`;
      md = `${ymd[2].padStart(2,"0")}-${ymd[3].padStart(2,"0")}`;
    } else if(mdOnly){
      md = `${mdOnly[1].padStart(2,"0")}-${mdOnly[2].padStart(2,"0")}`;
    } else return null;
    const merchant = cols[1];
    const nums = cols.filter((c,i)=>i>=2 && /^[\d,]+$/.test(c)).map(c=>parseInt(c.replace(/,/g,""),10));
    if(nums.length===0) return null;
    const wonBase = nums[0]; // 승인금액
    const fee = nums.length>1 ? nums[nums.length-1] : Math.round(wonBase*FX_FEE); // 수수료(마지막 숫자열), 없으면 계산
    const amount = wonBase + fee; // 합계(청구금액) = 승인금액 + 수수료
    return { date, md, merchant, wonBase, fee, amount };
  }).filter(Boolean);
}

// 미확정 해외결제 목록과 명세서 파싱결과를 날짜+금액 근접도로 매칭. 연도가 있으면 정확한 날짜로, 없으면 월-일로 매칭
function matchStatement(rows, unconfirmed){
  const used = new Set();
  const matches = [];
  rows.forEach(row=>{
    let best=null, bestDiff=Infinity;
    unconfirmed.forEach(r=>{
      if(used.has(r.id)) return;
      if(!r.date) return;
      const sameDate = row.date ? r.date===row.date : r.date.slice(5)===row.md;
      if(!sameDate) return;
      const diff = Math.abs(Number(r.amount||0)-row.amount);
      if(diff<bestDiff){ bestDiff=diff; best=r; }
    });
    if(best){ used.add(best.id); matches.push({row, record:best}); }
    else matches.push({row, record:null});
  });
  const unmatchedRecords = unconfirmed.filter(r=>!used.has(r.id));
  return { matches, unmatchedRecords };
}

async function parseCard(txt) {
  const r={};
  // 외화 감지: CAD17.52 / USD 12.50 형식
  const fxMatch = txt.match(/금액\s*([A-Z]{3})\s*([\d,.]+)/);
  const wonMatch = txt.match(/금액\s*([\d,]+)원/);

  if(fxMatch) {
    const currency = fxMatch[1];
    const foreign = parseFloat(fxMatch[2].replace(/,/g,""));
    r.foreignAmount = foreign;
    r.foreignCurrency = currency;
    const marketRate = await fetchRate(currency);
    if(marketRate) {
      const margin = FX_MARGIN[currency] || 1;
      const rate = marketRate * margin; // 카드사 실적용 예상 환율(마진 반영)
      const wonBase = Math.round(foreign * rate);
      const fee = Math.round(wonBase * FX_FEE);
      r.wonBase = wonBase;
      r.feeAmount = fee;
      r.amount = wonBase + fee;
      r.rate = rate;
      r.rateInfo = `${currency} ${foreign} × ${Math.round(rate).toLocaleString()}${margin>1?"(마진반영)":""} = ${wonBase.toLocaleString()}원 + 수수료 ${fee.toLocaleString()}원`;
    } else {
      r.rateError = true;
    }
  } else if(wonMatch) {
    r.amount = parseInt(wonMatch[1].replace(/,/g,""), 10);
  }

  const p=txt.match(/사용처\s*(.+)/), t=txt.match(/거래시간\s*(\d{2}\/\d{2})/);
  if(p) r.memo=p[1].trim();
  if(t) { const[mo,dy]=t[1].split("/"); r.date=`${new Date().getFullYear()}-${mo.padStart(2,"0")}-${dy.padStart(2,"0")}`; }
  return r;
}

function dlCSV(rows) {
  const hdr=["날짜","구분","유형","카테고리","대상","금액","메모","제외"];
  const body=rows.map(r=>[r.date,r.mode==="income"?"수입":"지출",r.type,r.category,r.mode==="income"?"":(r.target||""),r.amount,r.memo||"",r.excluded?"제외":""]);
  const csv=[hdr,...body].map(r=>r.map(v=>`"${String(v).replace(/"/g,'""')}"`).join(",")).join("\n");
  const a=document.createElement("a"); a.href=URL.createObjectURL(new Blob(["\uFEFF"+csv],{type:"text/csv;charset=utf-8;"}));
  a.download=`가계부_${new Date().toISOString().slice(0,7)}.csv`; a.click();
}

function loadArr(key,def) {
  try { const v=localStorage.getItem(key); if(!v)return def; const p=JSON.parse(v); return Array.isArray(p)&&p.length>0?p:def; } catch{return def;}
}

let _uid=Date.now(); const uid=()=>String(++_uid);
const blankE=(c)=>({mode:"expense",date:today(),type:"카드",   category:c||"식비",target:"개인",amount:"",memo:""});
const blankI=(c)=>({mode:"income", date:today(),type:"은행입금",category:c||"급여",target:"",   amount:"",memo:""});

/* ── 공용 UI ── */
function Row({label,children}){return (<div style={{display:"flex",alignItems:"center",gap:10}}><span style={{fontSize:13,color:"#64748b",minWidth:60,flexShrink:0}}>{label}</span>{children}</div>);}
function Seg({items,value,onChange,ac}){return (<div style={{display:"flex",gap:5,flex:1,flexWrap:"wrap"}}>{items.map(t=><button key={t} onClick={()=>onChange(t)} style={{flex:1,minWidth:44,padding:"8px 4px",borderRadius:8,fontSize:12,cursor:"pointer",fontWeight:600,whiteSpace:"nowrap",border:value===t?`1.5px solid ${ac.b}`:"1.5px solid #e2e8f0",background:value===t?ac.bg:"#f8fafc",color:value===t?ac.c:"#94a3b8"}}>{t}</button>)}</div>);}

/* ── 카테고리 행 (완전 독립 컴포넌트) ── */
function CatRow({cat, onEdit, onDelete}){
  return <div style={{display:"flex",alignItems:"center",gap:8,padding:"7px 10px",background:"#f8fafc",borderRadius:8,border:"1px solid #f1f5f9"}}>
    <span style={{flex:1,fontSize:13,color:"#1e293b",fontWeight:500}}>{cat}</span>
    <button onClick={onEdit}   style={Sc.cbEdit}>수정</button>
    <button onClick={onDelete} style={Sc.cbDel}>삭제</button>
  </div>;
}

/* ── 카테고리 수정 행 (완전 독립 컴포넌트, 자체 input state) ── */
function CatEditRow({initVal, onSave, onCancel}){
  const [val,setVal]=useState(initVal);
  return <div style={{display:"flex",alignItems:"center",gap:8,padding:"7px 10px",background:"#eff6ff",borderRadius:8,border:"1.5px solid #93c5fd"}}>
    <input autoFocus value={val} onChange={e=>setVal(e.target.value)}
      onKeyDown={e=>{if(e.key==="Enter")onSave(val);if(e.key==="Escape")onCancel();}}
      style={{flex:1,background:"#fff",border:"1.5px solid #93c5fd",borderRadius:6,color:"#1e293b",padding:"5px 9px",fontSize:13,outline:"none"}}/>
    <button onClick={()=>onSave(val)} style={Sc.cbSave}>저장</button>
    <button onClick={onCancel}        style={Sc.cbCancel}>취소</button>
  </div>;
}

/* ── 카테고리 추가 행 (완전 독립 컴포넌트, 자체 input state) ── */
function CatAddRow({onAdd, acColor}){
  const [val,setVal]=useState("");
  return <div style={{display:"flex",gap:8,marginTop:4}}>
    <input type="text" placeholder="새 카테고리 이름" value={val} onChange={e=>setVal(e.target.value)}
      onKeyDown={e=>{if(e.key==="Enter"){onAdd(val);setVal("");}}}
      style={{flex:1,background:"#fff",border:"1.5px solid #e2e8f0",borderRadius:9,color:"#1e293b",padding:"9px 12px",fontSize:14,outline:"none"}}/>
    <button onClick={()=>{onAdd(val);setVal("");}} style={{background:acColor,color:"#fff",border:"none",borderRadius:9,padding:"9px 16px",fontSize:14,fontWeight:700,cursor:"pointer",flexShrink:0}}>추가</button>
  </div>;
}

/* ── 통계 페이지 ── */
function StatsPage({mRecs,mExp,mInc,mET,mIT,expCats,fMonth,setFMonth,dlCSV,sorted,csvMonth,csvAll}){
  const [selTarget, setSelTarget] = useState("개인");
  const [aggMode, setAggMode] = useState("month"); // month | year
  // 집계표 전용 금액 표기: 1억 이상 "1억8,256만", 1만 이상 "5,432만", 그 미만은 원 단위
  const fmtAgg = n => {
    if(n==null) return "";
    const neg = n<0 ? "-" : "";
    if(Math.abs(n)<10000) return neg+Math.abs(n).toLocaleString("ko-KR");
    const man = Math.round(Math.abs(n)/10000);
    if(man>=10000){ const eok=Math.floor(man/10000), r=man%10000; return neg+eok+"억"+(r?r.toLocaleString("ko-KR")+"만":""); }
    return neg+man.toLocaleString("ko-KR")+"만";
  };
  const fmt = n => n==null?"":Number(n).toLocaleString("ko-KR")+"원";
  // fmtM: 파일 상단의 공통 함수 사용

  // 대상별 합계
  const targetTotals = TARGETS.map(t=>({
    target: t,
    total: mExp.filter(r=>r.target===t).reduce((s,r)=>s+Number(r.amount),0),
  }));

  // 선택된 대상의 카테고리별 분석
  const selExp = mExp.filter(r=>r.target===selTarget);
  const selTotal = selExp.reduce((s,r)=>s+Number(r.amount),0);
  const catBreakdown = expCats.map(cat=>({
    cat,
    total: selExp.filter(r=>r.category===cat).reduce((s,r)=>s+Number(r.amount),0),
  })).filter(x=>x.total>0).sort((a,b)=>b.total-a.total);

  // 수입 카테고리별
  const mIT2 = mInc.reduce((s,r)=>s+Number(r.amount),0);
  const incStats = ["급여","부업","이자","기타수입"].map(c=>({
    cat:c, total:mInc.filter(r=>r.category===c).reduce((s,r)=>s+Number(r.amount),0)
  })).filter(x=>x.total>0);

  const tColors = {"개인":["#3b82f6","#60a5fa"],"가족":["#f59e0b","#fbbf24"],"회사":["#10b981","#34d399"],"기타":["#8b5cf6","#a78bfa"]};

  // 월별 집계 (전체 기간, 최신월 먼저)
  const monthly = (()=>{
    const map = {};
    (sorted||[]).forEach(r=>{
      if(!r.date) return;
      const mo = r.date.slice(0,7);
      if(!map[mo]) map[mo] = {income:0, expense:0};
      if(r.mode==="income") map[mo].income += Number(r.amount||0);
      else map[mo].expense += Number(r.amount||0);
    });
    return Object.entries(map).sort(([a],[b])=>a<b?1:-1).map(([month,v])=>({month,...v}));
  })();

  // 연도별 집계 (monthly에서 합산, 최신 연도 먼저)
  const yearly = (()=>{
    const map = {};
    monthly.forEach(m=>{
      const y = m.month.slice(0,4);
      if(!map[y]) map[y] = {year:y, income:0, expense:0, months:0, latestMonth:m.month};
      map[y].income += m.income; map[y].expense += m.expense; map[y].months += 1;
      if(m.month>map[y].latestMonth) map[y].latestMonth = m.month;
    });
    return Object.values(map).sort((a,b)=>a.year<b.year?1:-1);
  })();

  return <div style={{paddingBottom:120}}>
    {/* 월별/연도별 집계 */}
    <div style={{margin:"14px 16px 0",background:"#fff",borderRadius:14,padding:"12px 12px 6px",boxShadow:"0 1px 4px #0000000d"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8,padding:"0 4px"}}>
        <div style={{fontSize:13,fontWeight:700,color:"#475569"}}>📆 집계 <span style={{fontSize:10,color:"#94a3b8",fontWeight:500}}>(탭하면 아래 상세가 바뀌어요)</span></div>
        <div style={{display:"flex",background:"#f1f5f9",borderRadius:8,padding:2}}>
          {[["month","월별"],["year","연도별"]].map(([k,l])=>(
            <button key={k} onClick={()=>setAggMode(k)} style={{border:"none",borderRadius:6,padding:"4px 10px",fontSize:11,fontWeight:700,cursor:"pointer",background:aggMode===k?"#fff":"transparent",color:aggMode===k?"#2563eb":"#94a3b8",boxShadow:aggMode===k?"0 1px 2px #0000001a":"none"}}>{l}</button>
          ))}
        </div>
      </div>
      <div style={{display:"flex",fontSize:10,color:"#94a3b8",padding:"0 4px 4px",fontWeight:600}}>
        <span style={{flex:1.1}}>{aggMode==="year"?"연도":"월"} <span style={{fontWeight:400}}>(원)</span></span><span style={{flex:1,textAlign:"right"}}>수입</span><span style={{flex:1,textAlign:"right"}}>지출</span><span style={{flex:1,textAlign:"right"}}>잔액</span>
      </div>
      <div style={{maxHeight:260,overflowY:"auto"}}>
        {monthly.length===0&&<div style={{textAlign:"center",color:"#94a3b8",fontSize:12,padding:"12px 0"}}>데이터 없음</div>}
        {aggMode==="month"&&monthly.map(m=>{
          const bal = m.income-m.expense;
          const sel = m.month===fMonth;
          return <div key={m.month} onClick={()=>setFMonth(m.month)} style={{display:"flex",alignItems:"center",padding:"8px 4px",borderTop:"1px solid #f1f5f9",background:sel?"#eff6ff":"transparent",borderRadius:sel?8:0,cursor:"pointer",fontSize:12}}>
            <span style={{flex:1.1,fontWeight:sel?800:600,color:sel?"#2563eb":"#1e293b"}}>{m.month.replace("-",".")}</span>
            <span style={{flex:1,textAlign:"right",color:"#16a34a",fontWeight:600}}>{m.income?fmtAgg(m.income):"-"}</span>
            <span style={{flex:1,textAlign:"right",color:"#dc2626",fontWeight:600}}>{m.expense?fmtAgg(m.expense):"-"}</span>
            <span style={{flex:1,textAlign:"right",color:bal>=0?"#2563eb":"#dc2626",fontWeight:700}}>{fmtAgg(bal)}</span>
          </div>;
        })}
        {aggMode==="year"&&yearly.map(y=>{
          const bal = y.income-y.expense;
          const sel = fMonth.slice(0,4)===y.year;
          return <div key={y.year} onClick={()=>{ setFMonth(y.latestMonth); setAggMode("month"); }} style={{display:"flex",alignItems:"center",padding:"10px 4px",borderTop:"1px solid #f1f5f9",background:sel?"#eff6ff":"transparent",borderRadius:sel?8:0,cursor:"pointer",fontSize:12}}>
            <span style={{flex:1.1,fontWeight:sel?800:700,color:sel?"#2563eb":"#1e293b"}}>{y.year}년<span style={{display:"block",fontSize:9,color:"#94a3b8",fontWeight:500}}>{y.months}개월</span></span>
            <span style={{flex:1,textAlign:"right",color:"#16a34a",fontWeight:600}}>{y.income?fmtAgg(y.income):"-"}</span>
            <span style={{flex:1,textAlign:"right",color:"#dc2626",fontWeight:600}}>{y.expense?fmtAgg(y.expense):"-"}</span>
            <span style={{flex:1,textAlign:"right",color:bal>=0?"#2563eb":"#dc2626",fontWeight:700}}>{fmtAgg(bal)}</span>
          </div>;
        })}
      </div>
    </div>

    {/* 월 선택 */}
    <div style={{padding:"14px 20px 10px"}}>
      <MonthPicker value={fMonth} onChange={setFMonth}/>
    </div>

    {/* 수입/지출 요약 */}
    <div style={{display:"flex",background:"#fff",margin:"0 16px 16px",borderRadius:14,padding:"16px 12px",boxShadow:"0 1px 4px #0000000d"}}>
      {[["수입",mIT,"#16a34a"],["지출",mET,"#dc2626"],["잔액",mIT-mET,mIT-mET>=0?"#2563eb":"#dc2626"]].map(([l,v,c])=>(
        <div key={l} style={{flex:1,textAlign:"center"}}>
          <div style={{fontSize:11,color:"#94a3b8",marginBottom:4}}>{l}</div>
          <div style={{fontSize:fmtM(v).length>8?13:16,fontWeight:800,color:c}}>{fmtM(v)}</div>
        </div>
      ))}
    </div>

    {/* 대상별 합계 탭 */}
    <div style={{padding:"0 16px 12px"}}>
      <div style={{fontSize:13,fontWeight:700,color:"#475569",marginBottom:10}}>👤 지출 — 대상별 분석</div>
      <div style={{display:"flex",gap:8,marginBottom:16}}>
        {targetTotals.map(({target,total})=>(
          <button key={target} onClick={()=>setSelTarget(target)} style={{
            flex:1, padding:"10px 4px", borderRadius:12, cursor:"pointer",
            border: selTarget===target ? `2px solid ${tColors[target][0]}` : "2px solid #f1f5f9",
            background: selTarget===target ? tColors[target][0]+"11" : "#fff",
            boxShadow:"0 1px 4px #0000000d",
          }}>
            <div style={{fontSize:11,color:selTarget===target?tColors[target][0]:"#94a3b8",fontWeight:700,marginBottom:4}}>{target}</div>
            <div style={{fontSize:fmtM(total).length>8?11:14,fontWeight:800,color:selTarget===target?tColors[target][0]:"#1e293b"}}>{fmtM(total)}</div>
          </button>
        ))}
      </div>

      {/* 선택된 대상의 카테고리 드릴다운 */}
      <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 1px 4px #0000000d",border:`1.5px solid ${tColors[selTarget][0]}22`}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
          <span style={{fontSize:13,fontWeight:700,color:tColors[selTarget][0]}}>{selTarget} 총 {fmt(selTotal)}</span>
          <span style={{fontSize:11,color:"#94a3b8"}}>{selExp.length}건</span>
        </div>
        {catBreakdown.length===0 && <div style={{fontSize:13,color:"#94a3b8",textAlign:"center",padding:"12px 0"}}>내역 없음</div>}
        {catBreakdown.map(({cat,total})=>{
          const pct = selTotal ? Math.round(total/selTotal*100) : 0;
          return <div key={cat} style={{marginBottom:14}}>
            <div style={{display:"flex",alignItems:"center",marginBottom:5}}>
              <span style={{flex:1,fontSize:13,color:"#1e293b",fontWeight:500}}>{cat}</span>
              <span style={{fontSize:11,color:"#94a3b8",marginRight:8}}>{pct}%</span>
              <span style={{fontSize:13,fontWeight:700,color:"#1e293b",minWidth:76,textAlign:"right"}}>{fmt(total)}</span>
            </div>
            <div style={{height:8,background:"#f1f5f9",borderRadius:4,overflow:"hidden"}}>
              <div style={{height:"100%",width:`${pct}%`,background:`linear-gradient(90deg,${tColors[selTarget][0]},${tColors[selTarget][1]})`,borderRadius:4,transition:"width .4s"}}/>
            </div>
          </div>;
        })}
      </div>
    </div>

    {/* 유형별 분석 */}
    <div style={{padding:"0 16px 16px"}}>
      <div style={{fontSize:13,fontWeight:700,color:"#475569",marginBottom:10}}>💳 지출 — 유형별</div>
      <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 1px 4px #0000000d"}}>
        {["카드","현금","은행"].map(type=>{
          const total = mExp.filter(r=>r.type===type).reduce((s,r)=>s+Number(r.amount),0);
          if(!total) return null;
          const pct = mET ? Math.round(total/mET*100) : 0;
          const typeColor = type==="카드"?"#3b82f6":type==="현금"?"#f59e0b":"#8b5cf6";
          const typeGrad  = type==="카드"?"#3b82f6,#60a5fa":type==="현금"?"#f59e0b,#fbbf24":"#8b5cf6,#a78bfa";
          return <div key={type} style={{marginBottom:14}}>
            <div style={{display:"flex",alignItems:"center",marginBottom:5}}>
              <span style={{flex:1,fontSize:13,color:"#1e293b",fontWeight:500}}>{type}</span>
              <span style={{fontSize:11,color:"#94a3b8",marginRight:8}}>{pct}%</span>
              <span style={{fontSize:13,fontWeight:700,color:typeColor,minWidth:76,textAlign:"right"}}>{fmt(total)}</span>
            </div>
            <div style={{height:8,background:"#f1f5f9",borderRadius:4,overflow:"hidden"}}>
              <div style={{height:"100%",width:`${pct}%`,background:`linear-gradient(90deg,${typeGrad})`,borderRadius:4,transition:"width .4s"}}/>
            </div>
          </div>;
        })}
        {mET===0 && <div style={{fontSize:13,color:"#94a3b8",textAlign:"center",padding:"12px 0"}}>내역 없음</div>}
      </div>
    </div>

    {/* 수입 카테고리별 */}
    <div style={{padding:"0 16px 16px"}}>
      <div style={{fontSize:13,fontWeight:700,color:"#475569",marginBottom:10}}>💰 수입 — 카테고리별</div>
      <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 1px 4px #0000000d"}}>
        {incStats.length===0&&<div style={{fontSize:13,color:"#94a3b8",textAlign:"center",padding:"12px 0"}}>내역 없음</div>}
        {incStats.map(({cat,total})=>{
          const pct = mIT2 ? Math.round(total/mIT2*100) : 0;
          return <div key={cat} style={{marginBottom:14}}>
            <div style={{display:"flex",alignItems:"center",marginBottom:5}}>
              <span style={{flex:1,fontSize:13,color:"#1e293b",fontWeight:500}}>{cat}</span>
              <span style={{fontSize:11,color:"#94a3b8",marginRight:8}}>{pct}%</span>
              <span style={{fontSize:13,fontWeight:700,color:"#16a34a",minWidth:76,textAlign:"right"}}>{fmt(total)}</span>
            </div>
            <div style={{height:8,background:"#f1f5f9",borderRadius:4,overflow:"hidden"}}>
              <div style={{height:"100%",width:`${pct}%`,background:"linear-gradient(90deg,#22c55e,#06b6d4)",borderRadius:4,transition:"width .4s"}}/>
            </div>
          </div>;
        })}
      </div>
    </div>

    {/* 다운로드 */}
    <div style={{padding:"0 16px 20px",display:"flex",flexDirection:"column",gap:10}}>
      <button onClick={()=>dlCSV(csvMonth)} style={{background:"#0f766e",color:"#fff",border:"none",borderRadius:12,padding:"13px",fontSize:15,fontWeight:700,cursor:"pointer"}}>
        📥 이번 달({fMonth.replace("-","년 ")}월) 다운로드
      </button>
      <button onClick={()=>dlCSV(csvAll)} style={{background:"#475569",color:"#fff",border:"none",borderRadius:12,padding:"13px",fontSize:15,fontWeight:700,cursor:"pointer"}}>
        📦 전체 내역 다운로드
      </button>
    </div>
  </div>;
}

/* ── CSV 업로드 페이지 ── */
function UploadPage({onImport, onBack, showToast}){
  const [preview, setPreview] = useState(null); // 파싱된 행 배열
  const [fileName, setFileName] = useState("");
  let _id = Date.now();
  const newUid = () => String(++_id);

  const parseCSV = (text) => {
    const lines = text.split(/\r?\n/).filter(l=>l.trim());
    if(lines.length < 2) return [];
    // 헤더 skip (첫 줄)
    return lines.slice(1).map(line=>{
      // 쌍따옴표 처리
      const cols = [];
      let cur="", inQ=false;
      for(let i=0;i<line.length;i++){
        const ch=line[i];
        if(ch==='"'){ inQ=!inQ; continue; }
        if(ch===','&&!inQ){ cols.push(cur.trim()); cur=""; continue; }
        cur+=ch;
      }
      cols.push(cur.trim());
      const [date,구분,type,category,target,amountRaw,memo,제외] = cols;
      const amount = parseInt((amountRaw||"").replace(/,/g,""), 10);
      if(!date||!구분||isNaN(amount)) return null;
      return {
        id: newUid(),
        mode: 구분==="수입"?"income":"expense",
        date: date.trim(),
        type: (type||"").trim(),
        category: (category||"").trim(),
        target: (target||"").trim(),
        amount,
        memo: (memo||"").trim(),
        ...((제외||"").trim()==="제외"?{excluded:true}:{}),
      };
    }).filter(Boolean);
  };

  const handleFile = (e) => {
    const file = e.target.files[0];
    if(!file) return;
    setFileName(file.name);
    const reader = new FileReader();
    reader.onload = (ev) => {
      // BOM 제거
      const text = ev.target.result.replace(/^\uFEFF/,"");
      const rows = parseCSV(text);
      if(rows.length===0) return showToast("파싱 실패 — 포맷을 확인하세요");
      setPreview(rows);
    };
    reader.readAsText(file, "utf-8");
  };

  const handleImport = () => {
    if(!preview||preview.length===0) return;
    onImport(preview);
    showToast(`${preview.length}건 가져오기 완료 ✓`);
    onBack();
  };

  const fmt = n => n==null?"":Number(n).toLocaleString("ko-KR")+"원";

  return <div style={{minHeight:"100vh",background:"#f8fafc",display:"flex",flexDirection:"column"}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"16px 20px",background:"#fff",borderBottom:"1px solid #f1f5f9",position:"sticky",top:0,zIndex:10}}>
      <span style={{fontSize:16,fontWeight:800,color:"#1e293b"}}>📂 데이터 가져오기</span>
      <button onClick={onBack} style={{background:"#f1f5f9",border:"none",color:"#64748b",borderRadius:8,padding:"6px 14px",fontSize:13,cursor:"pointer",fontWeight:600}}>← 닫기</button>
    </div>

    <div style={{padding:"20px",display:"flex",flexDirection:"column",gap:16}}>
      {/* 포맷 안내 */}
      <div style={{background:"#f0f9ff",borderRadius:12,padding:"14px 16px",border:"1px dashed #93c5fd"}}>
        <div style={{fontSize:12,color:"#2563eb",fontWeight:700,marginBottom:8}}>📋 CSV 파일 포맷</div>
        <div style={{fontSize:12,color:"#475569",lineHeight:1.8}}>
          <div>• 앱에서 다운로드한 CSV를 그대로 올려도 돼요</div>
          <div>• 직접 만들 경우 아래 헤더 순서를 지켜주세요</div>
        </div>
        <pre style={{fontSize:11,color:"#64748b",marginTop:8,lineHeight:1.7,overflowX:"auto"}}>
{`날짜,구분,유형,카테고리,대상,금액,메모
2025-04-24,지출,카드,식비,개인,19000,NHN링크
2025-04-01,수입,은행입금,급여,,3000000,4월급여`}
        </pre>
      </div>

      {/* 파일 선택 */}
      <label style={{display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:8,padding:"28px",background:"#fff",borderRadius:12,border:"2px dashed #e2e8f0",cursor:"pointer"}}>
        <span style={{fontSize:32}}>📁</span>
        <span style={{fontSize:14,color:"#475569",fontWeight:600}}>{fileName||"CSV 파일 선택"}</span>
        <span style={{fontSize:12,color:"#94a3b8"}}>탭해서 파일 선택</span>
        <input type="file" accept=".csv,text/csv" onChange={handleFile} style={{display:"none"}}/>
      </label>

      {/* 미리보기 */}
      {preview && <>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontSize:14,fontWeight:700,color:"#1e293b"}}>미리보기 ({preview.length}건)</span>
          <button onClick={()=>{setPreview(null);setFileName("");}} style={{background:"none",border:"none",color:"#94a3b8",fontSize:12,cursor:"pointer"}}>초기화</button>
        </div>
        <div style={{display:"flex",flexDirection:"column",gap:6,maxHeight:340,overflowY:"auto"}}>
          {preview.map((r,i)=>(
            <div key={i} style={{background:"#fff",borderRadius:10,padding:"10px 12px",border:"1px solid #f1f5f9",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <div>
                <div style={{display:"flex",gap:4,marginBottom:4,flexWrap:"wrap"}}>
                  <span style={{fontSize:10,borderRadius:4,padding:"2px 6px",fontWeight:600,background:r.mode==="income"?"#f0fdf4":"#fef2f2",color:r.mode==="income"?"#16a34a":"#dc2626"}}>{r.mode==="income"?"수입":"지출"}</span>
                  <span style={{fontSize:10,borderRadius:4,padding:"2px 6px",background:"#f1f5f9",color:"#64748b"}}>{r.category}</span>
                  {r.target&&<span style={{fontSize:10,borderRadius:4,padding:"2px 6px",background:"#fffbeb",color:"#d97706"}}>{r.target}</span>}
                </div>
                <div style={{fontSize:12,color:"#475569"}}>{r.date} · {r.memo||"—"}</div>
              </div>
              <div style={{fontSize:14,fontWeight:700,color:r.mode==="income"?"#16a34a":"#dc2626",textAlign:"right"}}>
                {r.mode==="income"?"+":"-"}{fmt(r.amount)}
              </div>
            </div>
          ))}
        </div>
        <button onClick={handleImport}
          style={{background:"linear-gradient(135deg,#2563eb,#7c3aed)",color:"#fff",border:"none",borderRadius:12,padding:"14px",fontSize:15,fontWeight:700,cursor:"pointer",width:"100%"}}>
          ✅ {preview.length}건 가져오기
        </button>
      </>}
    </div>
  </div>;
}

/* ── 설정 화면 ── */
// 터치식 월 선택기: 버튼을 누르면 연도 ◀▶ + 1~12월 버튼이 열려요 (회전식 대신)
function MonthPicker({value,onChange,flex=1,align="left",placeholder="월 선택"}){
  const [open,setOpen] = useState(false);
  const [year,setYear] = useState(()=>Number((value||todayStr()).slice(0,4)));
  const [vy,vm] = (value||todayStr().slice(0,7)).split("-").map(Number);
  const nowKey = todayStr().slice(0,7);
  const toggle = () => { setYear(vy); setOpen(o=>!o); };
  return <div style={{position:"relative",flex}}>
    <button onClick={toggle} style={{width:"100%",boxSizing:"border-box",background:"#f8fafc",border:"1.5px solid #e2e8f0",color:"#1e293b",borderRadius:8,padding:"8px 10px",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
      <span style={{color:value?"#1e293b":"#94a3b8"}}>{value?`${vy}년 ${vm}월`:placeholder}</span><span style={{color:"#94a3b8",fontSize:10}}>{open?"▲":"▼"}</span>
    </button>
    {open&&<>
      <div onClick={()=>setOpen(false)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:40}}/>
      <div style={{position:"absolute",top:"calc(100% + 6px)",[align]:0,width:260,zIndex:50,background:"#fff",border:"1px solid #e2e8f0",borderRadius:14,boxShadow:"0 8px 24px rgba(0,0,0,0.15)",padding:12}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
          <button onClick={()=>setYear(y=>y-1)} style={{background:"#f1f5f9",border:"none",borderRadius:8,width:36,height:32,fontSize:14,color:"#475569",cursor:"pointer"}}>◀</button>
          <span style={{fontSize:15,fontWeight:800,color:"#1e293b"}}>{year}년</span>
          <button onClick={()=>setYear(y=>y+1)} style={{background:"#f1f5f9",border:"none",borderRadius:8,width:36,height:32,fontSize:14,color:"#475569",cursor:"pointer"}}>▶</button>
        </div>
        <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:6}}>
          {Array.from({length:12},(_,i)=>i+1).map(m=>{
            const key = `${year}-${String(m).padStart(2,"0")}`;
            const sel = key===value;
            const isNow = key===nowKey;
            return <button key={m} onClick={()=>{onChange(key);setOpen(false);}} style={{padding:"10px 0",borderRadius:8,border:isNow&&!sel?"1.5px solid #93c5fd":"1.5px solid transparent",background:sel?"#2563eb":"#f8fafc",color:sel?"#fff":"#1e293b",fontSize:13,fontWeight:sel?800:600,cursor:"pointer"}}>{m}월</button>;
          })}
        </div>
      </div>
    </>}
  </div>;
}

function PaidCardList({paidCard}){
  const [open,setOpen]=useState(null);
  if(!paidCard||paidCard.length===0) return <div style={{fontSize:13,color:"#94a3b8"}}>아직 결제 완료된 카드 내역이 없어요</div>;
  const fmtD = d => `${Number(d.slice(5,7))}/${Number(d.slice(8,10))}`;
  return <div>
    {paidCard.map((mo,i)=>{
      const isOpen = open===mo.month;
      const dateLabel = mo.dates.length===1 ? `${fmtD(mo.dates[0])} 출금` : `${fmtD(mo.dates[0])} 외 ${mo.dates.length-1}일 출금`;
      return <div key={mo.month} style={{borderTop:i>0?"1px solid #f1f5f9":"none"}}>
        <div onClick={()=>setOpen(isOpen?null:mo.month)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",cursor:"pointer"}}>
          <div>
            <div style={{fontSize:12,color:"#64748b",fontWeight:600}}>{mo.month} 결제분 {isOpen?"▾":"▸"}</div>
            <div style={{fontSize:10,color:"#94a3b8"}}>{dateLabel} · {mo.items.length}건</div>
          </div>
          <span style={{fontSize:15,fontWeight:800,color:"#1e293b"}}>{mo.total.toLocaleString()}원 <span style={{color:"#16a34a",fontSize:12}}>✓</span></span>
        </div>
        {isOpen&&<div style={{background:"#f8fafc",borderRadius:8,padding:"4px 10px",marginBottom:8}}>
          {mo.items.map(r=>(<div key={r.id} style={{display:"flex",justifyContent:"space-between",gap:8,padding:"5px 0",fontSize:11,color:"#475569"}}>
            <span style={{flex:1,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{fmtD(r.date)} {r.memo||r.category}</span>
            <span style={{fontWeight:700}}>{Number(r.amount).toLocaleString()}원</span>
          </div>))}
        </div>}
      </div>;
    })}
  </div>;
}

function DashboardPage({autoBalance,startBalance,upcomingCard,paidCard,fixedInfo,spendStats,cardMonthly,onEnter,onSetupBalance,onOpenFixed}){
  const pct = (cur,pre) => pre>0 ? Math.round((cur-pre)/pre*100) : null;
  const monthPct = pct(spendStats.curMonth, spendStats.preMonth);
  const dayPct   = pct(spendStats.curDay,   spendStats.preDay);
  const weekPct  = pct(spendStats.curWeek,  spendStats.preWeek);
  const Trend = ({p}) => p==null?null:<span style={{fontSize:12,fontWeight:700,marginLeft:6,color:p>0?"#dc2626":"#2563eb"}}>{p>0?"▲":"▼"}{Math.abs(p)}%</span>;
  const maxCard = Math.max(1, ...cardMonthly.map(m=>m.total));
  const fmtMan = n => n>=10000 ? `${Math.round(n/10000)}만` : n.toLocaleString();

  return <div style={{minHeight:"100vh",background:"#f8fafc"}}>
    {/* 상단 히어로 (고정 높이, 잔고카드가 아래쪽에 살짝 겹치도록) */}
    <div style={{background:"linear-gradient(135deg,#2563eb,#1e40af)",padding:"28px 24px 56px",borderRadius:"0 0 28px 28px"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <div style={{fontSize:15,fontWeight:700,color:"#fff",opacity:0.9}}>₩ 가계부</div>
        <div style={{fontSize:13,fontWeight:600,color:"#fff",opacity:0.85}}>{todayLabel()}</div>
      </div>
    </div>

    <div style={{padding:"0 20px",marginTop:-40,display:"flex",flexDirection:"column",gap:12}}>
      {/* 잔고 카드 (히어로에 살짝 겹침) */}
      <div style={{background:"#fff",borderRadius:16,padding:"20px 22px",boxShadow:"0 8px 24px rgba(30,64,175,0.15)"}}>
        {startBalance?<>
          <div style={{fontSize:12,color:"#64748b",fontWeight:600}}>🏦 은행 잔고 (자동계산)</div>
          <div style={{fontSize:32,fontWeight:800,color:"#1e293b",marginTop:4}}>{Number(autoBalance).toLocaleString()}원</div>
          <div style={{fontSize:11,color:"#94a3b8",marginTop:2}}>시작 {startBalance.date} 기준 자동 합산</div>
        </>:<>
          <div style={{fontSize:13,color:"#64748b"}}>아직 시작 잔고가 설정되지 않았어요</div>
          <button onClick={onSetupBalance} style={{marginTop:10,background:"#2563eb",color:"#fff",border:"none",borderRadius:10,padding:"10px 16px",fontSize:13,fontWeight:700,cursor:"pointer"}}>잔고 설정하러 가기</button>
        </>}
      </div>

      {/* 이번 달 고정비 */}
      {fixedInfo.total>0&&<div onClick={onOpenFixed} style={{background:"#fff",borderRadius:14,padding:"14px 18px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer"}}>
        <span style={{fontSize:13,fontWeight:700,color:"#1e293b"}}>🔁 이번 달 고정비</span>
        <span style={{fontSize:13,fontWeight:800,color:fixedInfo.pending>0?"#f59e0b":"#16a34a"}}>{fixedInfo.pending>0?`${fixedInfo.pending}건 미입력 ›`:"모두 입력됨 ✓"}</span>
      </div>}

      {/* 당월/당일 지출 */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12}}>
        <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)"}}>
          <div style={{fontSize:11,color:"#64748b",fontWeight:600}}>당월 지출</div>
          <div style={{fontSize:18,fontWeight:800,color:"#1e293b",marginTop:2}}>{spendStats.curMonth.toLocaleString()}원<Trend p={monthPct}/></div>
          <div style={{fontSize:10,color:"#cbd5e1",marginTop:2}}>전월 {spendStats.cutoffDay}일까지 {spendStats.preMonth.toLocaleString()}원</div>
        </div>
        <div style={{background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)"}}>
          <div style={{fontSize:11,color:"#64748b",fontWeight:600}}>당일 지출</div>
          <div style={{fontSize:18,fontWeight:800,color:"#1e293b",marginTop:2}}>{spendStats.curDay.toLocaleString()}원<Trend p={dayPct}/></div>
          <div style={{fontSize:10,color:"#cbd5e1",marginTop:2}}>전일 {spendStats.preDay.toLocaleString()}원</div>
        </div>
        <div style={{gridColumn:"1 / -1",background:"#fff",borderRadius:14,padding:"14px 16px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)"}}>
          <div style={{fontSize:11,color:"#64748b",fontWeight:600}}>주간 지출 <span style={{fontWeight:400,color:"#94a3b8"}}>(월~{spendStats.dowName})</span></div>
          <div style={{fontSize:18,fontWeight:800,color:"#1e293b",marginTop:2}}>{spendStats.curWeek.toLocaleString()}원<Trend p={weekPct}/></div>
          <div style={{fontSize:10,color:"#cbd5e1",marginTop:2}}>전주 월~{spendStats.dowName}까지 {spendStats.preWeek.toLocaleString()}원</div>
        </div>
      </div>

      {/* 예정 카드 결제 (결제월별) */}
      <div style={{background:"#fff",borderRadius:16,padding:"18px 22px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)"}}>
        <div style={{fontSize:12,color:"#64748b",fontWeight:600,marginBottom:10}}>💳 예정 카드 결제</div>
        {upcomingCard.months.length===0&&<div style={{fontSize:14,color:"#94a3b8"}}>예정된 결제 없음</div>}
        {upcomingCard.months.map((mo,i)=>(
          <div key={mo.month} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"6px 0",borderTop:i>0?"1px solid #f1f5f9":"none"}}>
            <span style={{fontSize:12,color:"#64748b",fontWeight:600}}>{mo.month} 결제분</span>
            <span style={{fontSize:i===0?20:15,fontWeight:800,color:"#dc2626"}}>{mo.total.toLocaleString()}원</span>
          </div>
        ))}
      </div>

      {/* 결제 완료 카드 (최근 3개월) */}
      <div style={{background:"#fff",borderRadius:16,padding:"18px 22px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)"}}>
        <div style={{fontSize:12,color:"#64748b",fontWeight:600,marginBottom:6}}>✅ 결제 완료 카드 <span style={{fontSize:10,color:"#94a3b8",fontWeight:500}}>(탭하면 내역)</span></div>
        <PaidCardList paidCard={paidCard}/>
      </div>

      {/* 월별 카드 사용량 */}
      <div style={{background:"#fff",borderRadius:16,padding:"18px 22px",boxShadow:"0 4px 16px rgba(0,0,0,0.06)"}}>
        <div style={{fontSize:12,color:"#64748b",fontWeight:600,marginBottom:14}}>📊 월별 카드 사용량 (최근 6개월)</div>
        <div style={{display:"flex",alignItems:"flex-end",gap:8,height:140}}>
          {cardMonthly.map(m=>{
            const isCur = m.month===cardMonthly[cardMonthly.length-1].month;
            const h = Math.max(4, Math.round(m.total/maxCard*90));
            return <div key={m.month} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:4}}>
              <div style={{fontSize:10,color:"#64748b",fontWeight:700}}>{m.total>0?fmtMan(m.total):""}</div>
              <div style={{width:"100%",maxWidth:28,height:h,borderRadius:6,background:isCur?"#2563eb":"#bfdbfe"}}/>
              <div style={{fontSize:10,color:isCur?"#2563eb":"#94a3b8",fontWeight:isCur?800:600}}>{Number(m.month.slice(5,7))}월</div>
            </div>;
          })}
        </div>
      </div>

      {/* 가계부 열기 */}
      <button onClick={onEnter} style={{width:"100%",background:"#1e293b",color:"#fff",border:"none",borderRadius:14,padding:"18px 0",fontSize:16,fontWeight:800,cursor:"pointer",marginTop:8}}>가계부 열기 →</button>
      <div style={{textAlign:"center",color:"#cbd5e1",fontSize:11,paddingBottom:24}}>{APP_VERSION}</div>
    </div>
  </div>;
}

function FixedPage({candidates,excludedItems,onSave,onSkip,onRestore,onHide,onBack}){
  const t = new Date();
  const monthStr = `${t.getFullYear()}-${String(t.getMonth()+1).padStart(2,"0")}`;
  const lastDay = new Date(t.getFullYear(), t.getMonth()+1, 0).getDate();
  const [edits,setEdits] = useState({});
  const [askCore,setAskCore] = useState(null); // ✕ 누른 항목: 제외 방식 선택 중
  const val = c => ({checked:true, name:c.name, day:c.day, amount:c.amount, ...(edits[c.core]||{})});
  const set = (core,patch) => setEdits(e=>({...e,[core]:{...(e[core]||{}),...patch}}));
  const pending = candidates.filter(c=>!c.done);
  const done = candidates.filter(c=>c.done);
  const picked = pending.filter(c=>val(c).checked);
  const setAll = flag => setEdits(e=>{ const n={...e}; pending.forEach(c=>{ n[c.core]={...(n[c.core]||{}),checked:flag}; }); return n; });
  const total = picked.reduce((s,c)=>s+(Number(val(c).amount)||0),0);
  const inp = {padding:"7px 8px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:13,minWidth:0,boxSizing:"border-box"};
  const submit = () => {
    if(picked.length===0) return;
    const items = picked.map(c=>{
      const v = val(c);
      const dd = Math.min(Math.max(Number(v.day)||c.day,1),lastDay);
      return {mode:"expense",date:`${monthStr}-${String(dd).padStart(2,"0")}`,type:c.type,category:c.category,target:c.target,amount:Number(v.amount)||0,memo:v.name};
    });
    if(items.some(i=>!i.amount||!i.memo)) return alert("이름과 금액을 확인하세요");
    onSave(items);
    setEdits({});
  };
  return <div style={{minHeight:"100vh",background:"#f8fafc",paddingBottom:100}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 20px",background:"#fff",borderBottom:"1px solid #f1f5f9"}}>
      <span style={{fontSize:16,fontWeight:800,color:"#1e293b"}}>🔁 이번 달 고정비</span>
      <button onClick={onBack} style={{background:"#f1f5f9",border:"none",color:"#64748b",borderRadius:8,padding:"6px 14px",fontSize:13,cursor:"pointer",fontWeight:600}}>← 닫기</button>
    </div>
    <div style={{padding:"12px 20px 0",fontSize:11,color:"#94a3b8"}}>최근 3개월 중 2번 이상 반복된 지출을 자동으로 찾았어요. 이름·일자·금액은 고쳐서 입력할 수 있어요.</div>

    <div style={{padding:"12px 16px",display:"flex",flexDirection:"column",gap:10}}>
      {candidates.length===0&&<div style={{textAlign:"center",color:"#94a3b8",fontSize:13,padding:"30px 0"}}>반복된 지출이 아직 없어요<br/>(최근 3개월 중 2개월 이상 비슷한 이름이 있어야 해요)</div>}
      {pending.length>0&&<div style={{display:"flex",alignItems:"center",gap:8}}>
        <button onClick={()=>setAll(true)} style={{background:"#eff6ff",color:"#2563eb",border:"1px solid #bfdbfe",borderRadius:8,padding:"6px 12px",fontSize:12,fontWeight:700,cursor:"pointer"}}>전체 선택</button>
        <button onClick={()=>setAll(false)} style={{background:"#fff",color:"#64748b",border:"1px solid #e2e8f0",borderRadius:8,padding:"6px 12px",fontSize:12,fontWeight:700,cursor:"pointer"}}>전체 해제</button>
        <span style={{fontSize:11,color:"#94a3b8",marginLeft:"auto"}}>{picked.length}/{pending.length}건 선택</span>
      </div>}
      {pending.map(c=>{
        const v = val(c);
        return <div key={c.core} style={{background:"#fff",borderRadius:12,padding:"10px 12px",border:`1.5px solid ${v.checked?"#93c5fd":"#e2e8f0"}`,display:"flex",flexDirection:"column",gap:8}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <input type="checkbox" checked={v.checked} onChange={e=>set(c.core,{checked:e.target.checked})} style={{width:20,height:20,flexShrink:0}}/>
            <input type="text" value={v.name} onChange={e=>set(c.core,{name:e.target.value})} style={{...inp,flex:1,fontWeight:700}}/>
            <button onClick={()=>setAskCore(askCore===c.core?null:c.core)} style={{background:"none",border:"none",color:"#cbd5e1",fontSize:16,cursor:"pointer",padding:"0 2px"}}>✕</button>
          </div>
          {askCore===c.core&&<div style={{display:"flex",gap:6}}>
            <button onClick={()=>{onSkip(c.core);setAskCore(null);}} style={{flex:1,background:"#fef2f2",color:"#dc2626",border:"1px solid #fecaca",borderRadius:8,padding:"7px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>제외</button>
            <button onClick={()=>setAskCore(null)} style={{flex:1,background:"#fff",color:"#94a3b8",border:"1px solid #e2e8f0",borderRadius:8,padding:"7px 0",fontSize:12,cursor:"pointer"}}>취소</button>
          </div>}
          <div style={{display:"flex",alignItems:"center",gap:6}}>
            <input type="number" min="1" max="31" value={v.day} onChange={e=>set(c.core,{day:e.target.value})} style={{...inp,width:52,textAlign:"center"}}/>
            <span style={{fontSize:12,color:"#64748b"}}>일</span>
            <input type="number" value={v.amount} onChange={e=>set(c.core,{amount:e.target.value})} style={{...inp,flex:1,textAlign:"right"}}/>
            <span style={{fontSize:12,color:"#64748b"}}>원</span>
          </div>
          <div style={{fontSize:10,color:"#94a3b8"}}>{c.type}{c.target?` · ${c.target}`:""} · {c.category} · 최근 {c.lastDate.slice(5).replace("-","/")} {c.amount.toLocaleString()}원</div>
        </div>;
      })}
      {done.length>0&&<div style={{background:"#f0fdf4",borderRadius:12,padding:"10px 14px",border:"1px solid #bbf7d0"}}>
        <div style={{fontSize:11,color:"#16a34a",fontWeight:700,marginBottom:4}}>✓ 이번 달 입력됨</div>
        {done.map(c=><div key={c.core} style={{fontSize:12,color:"#475569",padding:"2px 0"}}>{c.name} · {c.amount.toLocaleString()}원 (지난 입력 기준)</div>)}
      </div>}
      {excludedItems.length>0&&<div style={{background:"#fff",borderRadius:12,padding:"10px 14px",border:"1px solid #e2e8f0",display:"flex",flexDirection:"column",gap:6}}>
        <div style={{fontSize:11,color:"#64748b",fontWeight:700}}>제외한 항목</div>
        {excludedItems.map(it=><div key={it.core} style={{display:"flex",alignItems:"center",gap:10,fontSize:12,color:"#475569"}}>
          <span style={{flex:1}}>{it.core}</span>
          <button onClick={()=>onRestore(it)} style={{background:"none",border:"none",color:"#2563eb",fontSize:12,cursor:"pointer",textDecoration:"underline",padding:0}}>복원</button>
          <button onClick={()=>onHide(it)} style={{background:"none",border:"none",color:"#dc2626",fontSize:12,cursor:"pointer",textDecoration:"underline",padding:0}}>제외</button>
        </div>)}
      </div>}
    </div>

    {pending.length>0&&<div style={{position:"fixed",left:0,right:0,bottom:0,padding:"12px 20px 20px",background:"#fff",borderTop:"1px solid #f1f5f9"}}>
      <button onClick={submit} disabled={picked.length===0} style={{width:"100%",background:picked.length?"#2563eb":"#cbd5e1",color:"#fff",border:"none",borderRadius:12,padding:"14px 0",fontSize:15,fontWeight:800,cursor:"pointer"}}>
        {picked.length}건 입력 · {total.toLocaleString()}원
      </button>
    </div>}
  </div>;
}

function CalendarPage({records,onBack,onEdit}){
  const [cursor,setCursor] = useState(()=>{ const n=new Date(); return {y:n.getFullYear(), m:n.getMonth()}; });
  const [selDay,setSelDay] = useState(null);

  const y=cursor.y, m=cursor.m;
  const firstDow = new Date(y,m,1).getDay();
  const daysInMonth = new Date(y,m+1,0).getDate();
  const monthStr = `${y}-${String(m+1).padStart(2,"0")}`;
  const today = todayStr();

  const dayTotals = {};
  records.forEach(r=>{
    if(!r.date || !r.date.startsWith(monthStr) || r.excluded) return;
    if(!dayTotals[r.date]) dayTotals[r.date] = {income:0, expense:0};
    if(r.mode==="income") dayTotals[r.date].income += Number(r.amount||0);
    else dayTotals[r.date].expense += Number(r.amount||0);
  });

  const cells = [];
  for(let i=0;i<firstDow;i++) cells.push(null);
  for(let d=1; d<=daysInMonth; d++) cells.push(d);

  const move = delta => { setSelDay(null); setCursor(c=>{ let nm=c.m+delta, ny=c.y; if(nm<0){nm=11;ny--;} if(nm>11){nm=0;ny++;} return {y:ny,m:nm}; }); };

  const selDateStr = selDay ? `${monthStr}-${String(selDay).padStart(2,"0")}` : null;
  const selRecords = selDateStr ? records.filter(r=>r.date===selDateStr).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0)) : [];
  const fmtMan = n => n>=10000 ? `${Math.round(n/10000)}만` : n.toLocaleString();

  return <div style={{minHeight:"100vh",background:"#f8fafc"}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 20px",background:"#fff",borderBottom:"1px solid #f1f5f9"}}>
      <span style={{fontSize:16,fontWeight:800,color:"#1e293b"}}>📅 달력</span>
      <button onClick={onBack} style={{background:"#f1f5f9",border:"none",color:"#64748b",borderRadius:8,padding:"6px 14px",fontSize:13,cursor:"pointer",fontWeight:600}}>← 닫기</button>
    </div>

    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 20px"}}>
      <button onClick={()=>move(-1)} style={{background:"none",border:"none",fontSize:18,color:"#64748b",cursor:"pointer",padding:"4px 10px"}}>◀</button>
      <span style={{fontSize:16,fontWeight:800,color:"#1e293b"}}>{y}년 {m+1}월</span>
      <button onClick={()=>move(1)} style={{background:"none",border:"none",fontSize:18,color:"#64748b",cursor:"pointer",padding:"4px 10px"}}>▶</button>
    </div>

    <div style={{padding:"0 12px"}}>
      <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",textAlign:"center",marginBottom:6}}>
        {["일","월","화","수","목","금","토"].map((w,i)=>(
          <div key={w} style={{fontSize:11,fontWeight:700,color:i===0?"#dc2626":i===6?"#2563eb":"#94a3b8",padding:"4px 0"}}>{w}</div>
        ))}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:4}}>
        {cells.map((d,i)=>{
          if(!d) return <div key={i}/>;
          const ds = `${monthStr}-${String(d).padStart(2,"0")}`;
          const t = dayTotals[ds];
          const isToday = ds===today;
          const isSel = ds===selDateStr;
          const dow = i%7;
          return <button key={i} onClick={()=>setSelDay(selDay===d?null:d)} style={{
              background: isSel?"#2563eb":isToday?"#eff6ff":"#fff",
              border: isToday&&!isSel?"1.5px solid #93c5fd":"1px solid #f1f5f9",
              borderRadius:10, padding:"6px 2px", minHeight:56,
              display:"flex", flexDirection:"column", alignItems:"center", gap:2, cursor:"pointer"
            }}>
            <span style={{fontSize:12,fontWeight:700,color:isSel?"#fff":dow===0?"#dc2626":dow===6?"#2563eb":"#1e293b"}}>{d}</span>
            {t?.expense>0&&<span style={{fontSize:9,color:isSel?"#fecaca":"#dc2626",fontWeight:700}}>-{fmtMan(t.expense)}</span>}
            {t?.income>0&&<span style={{fontSize:9,color:isSel?"#bfdbfe":"#2563eb",fontWeight:700}}>+{fmtMan(t.income)}</span>}
          </button>;
        })}
      </div>
    </div>

    {selDateStr&&<div style={{margin:"18px 16px 40px",display:"flex",flexDirection:"column",gap:8}}>
      <div style={{fontSize:12,color:"#64748b",fontWeight:700}}>{selDateStr} 거래 ({selRecords.length}건)</div>
      {selRecords.length===0&&<div style={{textAlign:"center",color:"#94a3b8",fontSize:13,padding:"16px 0"}}>이 날 거래 내역 없음</div>}
      {selRecords.map(r=>(
        <div key={r.id} onClick={()=>onEdit(r)} style={{background:"#fff",borderRadius:10,padding:"10px 14px",border:"1px solid #f1f5f9",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",opacity:r.excluded?0.5:1}}>
          <div>
            <div style={{fontSize:11,color:"#94a3b8"}}>{r.mode==="income"?"수입":"지출"} · {r.type}{r.target?` · ${r.target}`:""}{r.excluded&&<span style={{background:"#fef3c7",color:"#92400e",borderRadius:6,padding:"1px 6px",marginLeft:6,fontSize:10,fontWeight:700}}>합산제외</span>}</div>
            <div style={{fontSize:13,fontWeight:600,color:"#1e293b"}}>{r.memo||r.category}</div>
          </div>
          <span style={{fontSize:14,fontWeight:800,color:r.mode==="income"?"#2563eb":"#dc2626"}}>{r.mode==="income"?"+":"-"}{Number(r.amount).toLocaleString()}원</span>
        </div>
      ))}
    </div>}
  </div>;
}

function BalancePage({balances,onAdd,onDel,onBack,records,startBalance,setStartBalance,payDayOverrides}){
  const today=()=>{const n=new Date();return`${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,"0")}-${String(n.getDate()).padStart(2,"0")}`;};
  const [date,setDate]   = useState(today());
  const [label,setLabel] = useState("");
  const [amount,setAmount] = useState("");
  const [editStart,setEditStart] = useState(false);
  const [stAmount,setStAmount] = useState("");
  const [stDate,setStDate] = useState(today());

  const sorted=[...balances].sort((a,b)=> b.date!==a.date ? (b.date>a.date?1:-1) : (b.createdAt||0)-(a.createdAt||0));
  const latest=sorted[0];

  // 자동계산 잔액: 시작잔고 + (시작일 이후 거래 전부 합산). 카드는 결제일(없으면 구매일) 기준
  // 카드는 결제일(payDate) 기준, 단 해당 결제월에 예외(공휴일로 밀린 날짜 등)가 등록돼 있으면 그 날짜로 대체
  const effDate = r => {
    if(r.type!=="카드" || !r.payDate) return r.date;
    const month = r.payDate.slice(0,7);
    const override = (payDayOverrides||{})[month];
    if(override) return buildPayDate(month, override);
    return r.payDate;
  };
  const autoBalance = (()=>{
    if(!startBalance) return null;
    const todayStr = today();
    let bal = Number(startBalance.amount)||0;
    (records||[]).forEach(r=>{
      const d = effDate(r);
      if(!d || d < startBalance.date || d > todayStr) return; // 시작일~오늘 까지만 반영, 미래 결제예정 건은 제외
      bal += (r.mode==="income" ? Number(r.amount||0) : -Number(r.amount||0));
    });
    return bal;
  })();
  const diff = (autoBalance!=null && latest) ? autoBalance - Number(latest.amount) : null;

  const submit=()=>{
    if(!amount||isNaN(amount)) return alert("금액을 입력하세요");
    onAdd({date, label:label||"주거래", amount:Number(amount)});
    setAmount(""); setLabel("");
  };
  const submitStart=()=>{
    if(!stAmount||isNaN(stAmount)) return alert("금액을 입력하세요");
    setStartBalance(stAmount, stDate);
    setEditStart(false);
  };

  return <div style={{minHeight:"100vh",background:"#f8fafc"}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 20px",background:"#fff",borderBottom:"1px solid #f1f5f9"}}>
      <span style={{fontSize:16,fontWeight:800,color:"#1e293b"}}>🏦 잔고</span>
      <button onClick={onBack} style={{background:"#f1f5f9",border:"none",color:"#64748b",borderRadius:8,padding:"6px 14px",fontSize:13,cursor:"pointer",fontWeight:600}}>← 닫기</button>
    </div>

    {/* 시작 잔고 설정 */}
    {(!startBalance||editStart)&&<div style={{margin:"16px 20px",background:"#fff",borderRadius:14,padding:"16px",border:"1.5px solid #93c5fd",display:"flex",flexDirection:"column",gap:10}}>
      <div style={{fontSize:13,fontWeight:800,color:"#2563eb"}}>📌 시작 잔고 설정 {startBalance?"(변경)":"— 자동계산의 기준점이에요"}</div>
      <div style={{fontSize:12,color:"#64748b"}}>이 날짜의 실제 은행 잔고를 입력하면, 그 이후 거래를 자동으로 더하고 빼서 현재 잔액을 계산해요.</div>
      <input type="date" value={stDate} onChange={e=>setStDate(e.target.value)} style={{padding:"10px 12px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:14}}/>
      <input type="number" placeholder="그 날짜 기준 실제 잔고 (원)" value={stAmount} onChange={e=>setStAmount(e.target.value)} style={{padding:"10px 12px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:14}}/>
      <div style={{display:"flex",gap:8}}>
        <button onClick={submitStart} style={{flex:1,background:"#2563eb",color:"#fff",border:"none",borderRadius:10,padding:"10px 0",fontSize:14,fontWeight:700,cursor:"pointer"}}>설정</button>
        {startBalance&&<button onClick={()=>setEditStart(false)} style={{background:"#f1f5f9",color:"#64748b",border:"none",borderRadius:10,padding:"10px 16px",fontSize:14,cursor:"pointer"}}>취소</button>}
      </div>
    </div>}

    {/* 자동계산 잔액 */}
    {startBalance&&!editStart&&<div style={{margin:"16px 20px",background:"#2563eb",borderRadius:14,padding:"18px 20px",color:"#fff"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start"}}>
        <div style={{fontSize:12,opacity:0.85}}>자동계산 잔액 (거래내역 기준)</div>
        <button onClick={()=>{setStAmount(String(startBalance.amount));setStDate(startBalance.date);setEditStart(true);}} style={{background:"rgba(255,255,255,0.2)",border:"none",color:"#fff",borderRadius:6,padding:"3px 8px",fontSize:11,cursor:"pointer"}}>시작잔고 변경</button>
      </div>
      <div style={{fontSize:28,fontWeight:800,marginTop:4}}>{Number(autoBalance).toLocaleString()}원</div>
      <div style={{fontSize:11,opacity:0.75,marginTop:4}}>시작 {startBalance.date} · {Number(startBalance.amount).toLocaleString()}원 기준</div>
    </div>}

    {/* 실제(수동) 확인 잔고 + 차액 */}
    {latest&&<div style={{margin:"0 20px 16px",background:"#fff",borderRadius:14,padding:"16px 20px",border:"1px solid #e2e8f0"}}>
      <div style={{fontSize:12,color:"#64748b"}}>{latest.label} · {latest.date} 실제 확인 잔고</div>
      <div style={{fontSize:22,fontWeight:800,color:"#1e293b",marginTop:2}}>{Number(latest.amount).toLocaleString()}원</div>
      {diff!=null&&<div style={{marginTop:8,fontSize:13,fontWeight:700,color:diff===0?"#16a34a":"#dc2626"}}>
        {diff===0?"✅ 자동계산과 일치":`⚠️ 차액 ${diff>0?"+":""}${diff.toLocaleString()}원 (${diff>0?"자동계산이 더 큼 — 빠뜨린 지출이 있을 수 있어요":"자동계산이 더 작음 — 빠뜨린 수입이 있을 수 있어요"})`}
      </div>}
    </div>}

    <div style={{margin:"0 20px 16px",background:"#fff",borderRadius:14,padding:"16px",border:"1px solid #e2e8f0",display:"flex",flexDirection:"column",gap:10}}>
      <div style={{fontSize:13,fontWeight:700,color:"#1e293b"}}>실제 잔고 확인 기록 추가</div>
      <div style={{fontSize:11,color:"#94a3b8",marginTop:-6}}>은행 앱에서 실제 잔고 확인 후 입력 → 위 자동계산이랑 맞는지 대조</div>
      <div style={{fontSize:12,fontWeight:700,color:"#b45309",background:"#fffbeb",border:"1px solid #fde68a",borderRadius:8,padding:"8px 10px"}}>📌 매월 10~14일 사이에 꼭 기록하세요 (15일 입금 전 잔고 기준)</div>
      <input type="date" value={date} onChange={e=>setDate(e.target.value)} style={{padding:"10px 12px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:14}}/>
      <input type="text" placeholder="계좌명 (예: 주거래, 사업자통장) — 생략가능" value={label} onChange={e=>setLabel(e.target.value)} style={{padding:"10px 12px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:14}}/>
      <input type="number" placeholder="실제 잔고 (원)" value={amount} onChange={e=>setAmount(e.target.value)} style={{padding:"10px 12px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:14}}/>
      <button onClick={submit} style={{background:"#2563eb",color:"#fff",border:"none",borderRadius:10,padding:"12px 0",fontSize:15,fontWeight:700,cursor:"pointer"}}>기록 추가</button>
    </div>

    <div style={{margin:"0 20px",display:"flex",flexDirection:"column",gap:8,paddingBottom:40}}>
      <div style={{fontSize:12,color:"#64748b",fontWeight:700}}>확인 기록 히스토리 ({sorted.length}건)</div>
      {sorted.map(b=>(
        <div key={b.id} style={{background:"#fff",borderRadius:10,padding:"10px 14px",border:"1px solid #f1f5f9",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:13,fontWeight:700,color:"#1e293b"}}>{b.label}</div>
            <div style={{fontSize:11,color:"#94a3b8"}}>{b.date}</div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <span style={{fontSize:14,fontWeight:800,color:"#1e293b"}}>{Number(b.amount).toLocaleString()}원</span>
            <button onClick={()=>onDel(b.id)} style={{background:"#fef2f2",color:"#dc2626",border:"none",borderRadius:8,padding:"6px 10px",fontSize:12,cursor:"pointer",fontWeight:600}}>삭제</button>
          </div>
        </div>
      ))}
      {sorted.length===0&&<div style={{textAlign:"center",color:"#94a3b8",fontSize:13,padding:"20px 0"}}>아직 기록된 잔고가 없어요</div>}
    </div>
  </div>;
}

function ForeignConfirmRow({r, onConfirm}){
  const [fa,setFa]=useState(r.foreignAmount||"");
  const [wb,setWb]=useState(r.wonBase||"");
  const [fee,setFee]=useState(r.feeAmount||"");
  const onFa=v=>{
    setFa(v);
    if(r.rate){ const nwb=Math.round(Number(v)*r.rate); const nfee=Math.round(nwb*FX_FEE); setWb(nwb); setFee(nfee); }
  };
  const onWb=v=>{ setWb(v); setFee(Math.round(Number(v)*FX_FEE)); };
  const total = (Number(wb)||0)+(Number(fee)||0);
  return <div style={{background:"#fff",borderRadius:10,padding:"10px 12px",border:"1px solid #fde68a",display:"flex",flexDirection:"column",gap:6}}>
    <div style={{fontSize:12,color:"#1e293b"}}><b>{r.memo||r.category}</b> · {r.date} · {r.foreignCurrency}</div>
    <div style={{display:"flex",gap:6,alignItems:"center"}}>
      <span style={{fontSize:11,color:"#92400e",minWidth:44}}>외화금액</span>
      <input type="number" value={fa} onChange={e=>onFa(e.target.value)} style={{flex:1,minWidth:0,padding:"6px 8px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:13}}/>
    </div>
    <div style={{display:"flex",gap:6,alignItems:"center"}}>
      <span style={{fontSize:11,color:"#92400e",minWidth:44}}>승인금액</span>
      <input type="number" value={wb} onChange={e=>onWb(e.target.value)} style={{flex:1,minWidth:0,padding:"6px 8px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:13}}/>
    </div>
    <div style={{display:"flex",gap:6,alignItems:"center"}}>
      <span style={{fontSize:11,color:"#92400e",minWidth:44}}>수수료</span>
      <input type="number" value={fee} onChange={e=>setFee(e.target.value)} style={{flex:1,minWidth:0,padding:"6px 8px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:13}}/>
    </div>
    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginTop:2}}>
      <span style={{fontSize:12,fontWeight:700,color:"#92400e"}}>합계 {total.toLocaleString()}원</span>
      <button onClick={()=>onConfirm(r.id,{foreignAmount:Number(fa)||0,wonBase:Number(wb)||0,feeAmount:Number(fee)||0,amount:total})}
        style={{background:"#f59e0b",color:"#fff",border:"none",borderRadius:8,padding:"6px 14px",fontSize:12,fontWeight:700,cursor:"pointer"}}>✔ 확정</button>
    </div>
  </div>;
}

function SettingsPage({expCats,setExpCats,incCats,setIncCats,onBack,showToast,records,handleDel,cardPayDay,setCardPayDay,payDayOverrides,setMonthOverride,confirmForeign,markAllForeignUnconfirmed,dupIgnore,setDupIgnore}){
  const [editIdx,setEditIdx]=useState(null); // {type,idx}
  const [payDayInput,setPayDayInput]=useState(cardPayDay);
  const [ovMonth,setOvMonth]=useState("");
  const [ovDay,setOvDay]=useState("");

  // 미확정 해외결제 (문자파싱 직후 저장된 추정치, 아직 실제 금액으로 확정 안 된 것)
  const unconfirmedForeign = (records||[]).filter(r=>r.foreignCurrency && r.confirmed===false);
  const allForeignCount = (records||[]).filter(r=>r.foreignCurrency).length;
  const alreadyUnconfirmableCount = (records||[]).filter(r=>r.foreignCurrency && r.confirmed!==true).length - unconfirmedForeign.length; // confirmed가 아예 없는(undefined) 과거건 수
  const [showStatement,setShowStatement] = useState(false);
  const [statementText,setStatementText] = useState("");
  const [matchResult,setMatchResult] = useState(null); // {matches, unmatchedRecords}
  const [checkedRows,setCheckedRows] = useState({});

  const doMatch=()=>{
    const rows = parseStatementPaste(statementText);
    if(rows.length===0) return showToast("파싱 실패 — 형식을 확인하세요");
    const result = matchStatement(rows, unconfirmedForeign);
    setMatchResult(result);
    const init={}; result.matches.forEach((m,i)=>{ if(m.record) init[i]=true; });
    setCheckedRows(init);
  };
  const applyMatches=()=>{
    let n=0;
    matchResult.matches.forEach((m,i)=>{
      if(!m.record || !checkedRows[i]) return;
      confirmForeign(m.record.id, {wonBase:m.row.wonBase, feeAmount:m.row.fee, amount:m.row.amount});
      n++;
    });
    showToast(`${n}건 일괄 확정됨`);
    setShowStatement(false); setStatementText(""); setMatchResult(null); setCheckedRows({});
  };

  // 중복 항목 그룹화 (날짜+구분+유형+카테고리+대상+금액+메모 모두 같은 것)
  const dupGroups = (()=>{
    const map={};
    (records||[]).forEach(r=>{
      const key=[r.date,r.mode,r.type,r.category,r.target||"",r.amount,r.memo||""].join("|");
      if(!map[key]) map[key]=[];
      map[key].push(r);
    });
    const ign = {}; (dupIgnore||[]).forEach(x=>{ ign[x.key]=x.count; });
    return Object.entries(map)
      .map(([k,g])=>{ g.key=k; return g; })
      .filter(g=>g.length>1 && !(ign[g.key]>=g.length)) // 중복 아님 처리한 건수 이하이면 숨김, 건수가 늘면 다시 표시
      .sort((a,b)=>b.length-a.length);
  })();
  const ignoreDupGroup=g=>{
    const r=g[0];
    const entry={key:g.key,count:g.length,label:`${r.memo||r.category} · ${r.date} · ${Number(r.amount).toLocaleString()}원`};
    setDupIgnore([...(dupIgnore||[]).filter(x=>x.key!==g.key),entry]);
    showToast("중복 아님으로 처리됨");
  };
  const restoreDup=key=>setDupIgnore((dupIgnore||[]).filter(x=>x.key!==key));
  const delDupGroup=(group,keepOne)=>{
    const targets = keepOne ? group.slice(1) : group;
    targets.forEach(r=>handleDel(r.id));
    showToast(`${targets.length}건 삭제됨`);
  };

  const doEdit=(type,idx,val)=>{
    const v=val.trim(); if(!v)return;
    if(type==="exp"){const n=[...expCats];n[idx]=v;setExpCats(n);}
    else            {const n=[...incCats];n[idx]=v;setIncCats(n);}
    setEditIdx(null); showToast("수정됨 ✓");
  };
  const doDelete=(type,idx)=>{
    if(type==="exp"){if(expCats.length<=1)return showToast("최소 1개 필요");setExpCats(expCats.filter((_,i)=>i!==idx));}
    else            {if(incCats.length<=1)return showToast("최소 1개 필요");setIncCats(incCats.filter((_,i)=>i!==idx));}
    showToast("삭제됨");
  };
  const doAdd=(type,val)=>{
    const v=val.trim(); if(!v)return;
    if(type==="exp"){if(expCats.includes(v))return showToast("이미 있어요");setExpCats([...expCats,v]);}
    else            {if(incCats.includes(v))return showToast("이미 있어요");setIncCats([...incCats,v]);}
    showToast("추가됨 ✓");
  };

  return <div style={{minHeight:"100vh",background:"#f8fafc",display:"flex",flexDirection:"column"}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"16px 20px",background:"#fff",borderBottom:"1px solid #f1f5f9",position:"sticky",top:0,zIndex:10}}>
      <span style={{fontSize:16,fontWeight:800,color:"#1e293b"}}>⚙️ 카테고리 설정</span>
      <button onClick={onBack} style={{background:"#f1f5f9",border:"none",color:"#64748b",borderRadius:8,padding:"6px 14px",fontSize:13,cursor:"pointer",fontWeight:600}}>← 닫기</button>
    </div>
    <div style={{padding:"16px 20px",display:"flex",flexDirection:"column",gap:10,paddingBottom:60}}>
      {allForeignCount>0&&alreadyUnconfirmableCount>0&&<div style={{background:"#f0f9ff",border:"1px solid #bae6fd",borderRadius:12,padding:"12px 16px",display:"flex",alignItems:"center",gap:10}}>
        <span style={{fontSize:12,color:"#0369a1",flex:1}}>과거 해외결제 {alreadyUnconfirmableCount}건이 아직 검토 목록에 안 잡혀있어요</span>
        <button onClick={markAllForeignUnconfirmed} style={{background:"#0369a1",color:"#fff",border:"none",borderRadius:8,padding:"6px 12px",fontSize:11,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>전부 미확정으로</button>
      </div>}
      {unconfirmedForeign.length>0&&<div style={{background:"#fffbeb",border:"1.5px solid #fde68a",borderRadius:12,padding:"14px 16px",display:"flex",flexDirection:"column",gap:10}}>
        <div style={{fontSize:13,fontWeight:800,color:"#92400e"}}>🌏 미확정 해외결제 — {unconfirmedForeign.length}건</div>
        <div style={{fontSize:11,color:"#92400e",opacity:0.8,marginTop:-6}}>명세서 실제 금액으로 고치고 확정 누르면 목록에서 사라져요</div>
        {!showStatement&&<button onClick={()=>setShowStatement(true)} style={{background:"#f59e0b",color:"#fff",border:"none",borderRadius:8,padding:"8px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>📋 명세서 붙여넣기로 일괄매칭</button>}
        {showStatement&&<div style={{display:"flex",flexDirection:"column",gap:8}}>
          <div style={{fontSize:11,color:"#92400e"}}>엑셀에서 날짜·가맹점명·금액 표 영역을 복사해서 붙여넣으세요</div>
          <textarea value={statementText} onChange={e=>setStatementText(e.target.value)} placeholder={"08/10\tCINEPLEX 8030 WEB QPS\t96,043\t...\n08/12\tDOLLARAMA # 296\t42,289\t..."} rows={5}
            style={{padding:"8px 10px",borderRadius:8,border:"1px solid #fde68a",fontSize:12,fontFamily:"monospace"}}/>
          <div style={{display:"flex",gap:8}}>
            <button onClick={doMatch} style={{flex:1,background:"#f59e0b",color:"#fff",border:"none",borderRadius:8,padding:"8px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>매칭하기</button>
            <button onClick={()=>{setShowStatement(false);setStatementText("");setMatchResult(null);}} style={{background:"#fff",color:"#92400e",border:"1px solid #fde68a",borderRadius:8,padding:"8px 14px",fontSize:12,cursor:"pointer"}}>취소</button>
          </div>
          {matchResult&&<div style={{display:"flex",flexDirection:"column",gap:8,marginTop:4}}>
            {matchResult.matches.map((m,i)=>(
              <div key={i} style={{background:"#fff",borderRadius:10,padding:"8px 10px",border:`1px solid ${m.record?"#bbf7d0":"#fecaca"}`,fontSize:11,display:"flex",alignItems:"center",gap:8}}>
                {m.record?<input type="checkbox" checked={!!checkedRows[i]} onChange={e=>setCheckedRows({...checkedRows,[i]:e.target.checked})} style={{width:16,height:16}}/>:<span style={{fontSize:14}}>⚠️</span>}
                <div style={{flex:1}}>
                  <div style={{fontWeight:700,color:"#1e293b"}}>{m.row.date||m.row.md} · {m.row.merchant} · {m.row.wonBase.toLocaleString()}+{m.row.fee.toLocaleString()}={m.row.amount.toLocaleString()}원</div>
                  {m.record?<div style={{color:"#16a34a"}}>→ 매칭됨: {m.record.memo||m.record.category} (기존 추정 {Number(m.record.amount).toLocaleString()}원)</div>
                    :<div style={{color:"#dc2626"}}>매칭되는 미확정 건 없음 (날짜 다르거나 이미 확정됨)</div>}
                </div>
              </div>
            ))}
            {matchResult.unmatchedRecords.length>0&&<div style={{fontSize:11,color:"#92400e"}}>⚠️ 명세서에 없는 미확정 건 {matchResult.unmatchedRecords.length}개는 그대로 남아요</div>}
            <button onClick={applyMatches} style={{background:"#16a34a",color:"#fff",border:"none",borderRadius:8,padding:"10px 0",fontSize:13,fontWeight:700,cursor:"pointer"}}>체크된 항목 일괄 확정</button>
          </div>}
        </div>}
        {unconfirmedForeign.map(r=><ForeignConfirmRow key={r.id} r={r} onConfirm={confirmForeign}/>)}
      </div>}
      {dupGroups.length>0&&<div style={{background:"#fef2f2",border:"1.5px solid #fca5a5",borderRadius:12,padding:"14px 16px",display:"flex",flexDirection:"column",gap:10}}>
        <div style={{fontSize:13,fontWeight:800,color:"#dc2626"}}>🧹 중복 항목 발견 — {dupGroups.length}건</div>
        {dupGroups.map((g,i)=>{
          const r=g[0];
          return <div key={i} style={{background:"#fff",borderRadius:10,padding:"10px 12px",border:"1px solid #fecaca",display:"flex",flexDirection:"column",gap:6}}>
            <div style={{fontSize:12,color:"#1e293b"}}>
              <b>{r.memo||r.category}</b> · {r.date} · {Number(r.amount).toLocaleString()}원 · <span style={{color:"#dc2626",fontWeight:700}}>{g.length}개 중복</span>
            </div>
            <div style={{display:"flex",gap:6}}>
              <button onClick={()=>delDupGroup(g,true)} style={{flex:1,background:"#eff6ff",color:"#2563eb",border:"none",borderRadius:8,padding:"7px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>1개만 남기고 {g.length-1}개 삭제</button>
              <button onClick={()=>delDupGroup(g,false)} style={{flex:1,background:"#fef2f2",color:"#dc2626",border:"none",borderRadius:8,padding:"7px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>{g.length}개 전체 삭제</button>
            </div>
            <button onClick={()=>ignoreDupGroup(g)} style={{background:"#f0fdf4",color:"#16a34a",border:"1px solid #bbf7d0",borderRadius:8,padding:"7px 0",fontSize:12,fontWeight:700,cursor:"pointer"}}>중복 아님 (실제로 {g.length}건 결제)</button>
          </div>;
        })}
      </div>}
      {(dupIgnore||[]).length>0&&<div style={{background:"#f8fafc",border:"1px solid #e2e8f0",borderRadius:12,padding:"10px 14px",display:"flex",flexDirection:"column",gap:6}}>
        <div style={{fontSize:12,fontWeight:700,color:"#64748b"}}>중복 아님 처리한 항목 ({dupIgnore.length})</div>
        {dupIgnore.map(x=>(<div key={x.key} style={{display:"flex",alignItems:"center",gap:8,fontSize:11,color:"#475569"}}>
          <span style={{flex:1,minWidth:0}}>{x.label} · {x.count}건</span>
          <button onClick={()=>restoreDup(x.key)} style={{background:"none",border:"none",color:"#2563eb",fontSize:11,cursor:"pointer",textDecoration:"underline",padding:0,whiteSpace:"nowrap"}}>되돌리기</button>
        </div>))}
      </div>}
      <div style={{background:"#eff6ff",border:"1px solid #bfdbfe",borderRadius:12,padding:"12px 16px",display:"flex",alignItems:"center",gap:10}}>
        <span style={{fontSize:13,color:"#1e293b",fontWeight:700,flex:1}}>💳 카드 결제일(매달 며칠)</span>
        <input type="number" min="1" max="31" value={payDayInput} onChange={e=>setPayDayInput(e.target.value)}
          onBlur={()=>{ if(payDayInput&&!isNaN(payDayInput)) setCardPayDay(payDayInput); }}
          style={{width:60,padding:"6px 8px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:14,textAlign:"center"}}/>
        <span style={{fontSize:13,color:"#64748b"}}>일</span>
      </div>
      <div style={{background:"#fefce8",border:"1px solid #fde68a",borderRadius:12,padding:"12px 16px",display:"flex",flexDirection:"column",gap:8}}>
        <div style={{fontSize:13,fontWeight:700,color:"#92400e"}}>📅 결제월별 예외 (공휴일 등으로 며칠 밀린 달만)</div>
        <div style={{fontSize:11,color:"#92400e",opacity:0.8}}>통장에서 실제 결제일 확인되면 그 달만 등록 — 해당 월 카드거래 전부에 자동 적용돼요</div>
        {Object.entries(payDayOverrides||{}).sort().map(([m,d])=>(
          <div key={m} style={{display:"flex",alignItems:"center",gap:8,background:"#fff",borderRadius:8,padding:"6px 10px"}}>
            <span style={{fontSize:13,flex:1}}>{m} → <b>{d}일</b></span>
            <button onClick={()=>setMonthOverride(m,null)} style={{background:"#fef2f2",color:"#dc2626",border:"none",borderRadius:6,padding:"4px 8px",fontSize:11,cursor:"pointer"}}>삭제</button>
          </div>
        ))}
        <div style={{display:"flex",gap:6}}>
          <MonthPicker value={ovMonth} onChange={setOvMonth} flex={1}/>
          <input type="number" min="1" max="31" placeholder="일" value={ovDay} onChange={e=>setOvDay(e.target.value)} style={{width:50,padding:"6px 8px",borderRadius:8,border:"1px solid #e2e8f0",fontSize:13,textAlign:"center"}}/>
          <button onClick={()=>{ if(!ovMonth||!ovDay) return; setMonthOverride(ovMonth,ovDay); setOvMonth(""); setOvDay(""); }} style={{background:"#f59e0b",color:"#fff",border:"none",borderRadius:8,padding:"6px 14px",fontSize:13,fontWeight:700,cursor:"pointer"}}>등록</button>
        </div>
      </div>
      <div style={{fontSize:12,color:"#64748b",fontWeight:700,letterSpacing:0.5,marginTop:4}}>💸 지출 카테고리</div>
      {expCats.map((c,i)=>(
        editIdx?.type==="exp"&&editIdx.idx===i
          ? <CatEditRow key={`exp-edit-${i}`} initVal={c} onSave={v=>doEdit("exp",i,v)} onCancel={()=>setEditIdx(null)}/>
          : <CatRow    key={`exp-${i}`}       cat={c}     onEdit={()=>setEditIdx({type:"exp",idx:i})} onDelete={()=>doDelete("exp",i)}/>
      ))}
      <CatAddRow onAdd={v=>doAdd("exp",v)} acColor="#2563eb"/>

      <div style={{borderTop:"1px solid #f1f5f9",marginTop:8,paddingTop:16,fontSize:12,color:"#64748b",fontWeight:700,letterSpacing:0.5}}>💰 수입 카테고리</div>
      {incCats.map((c,i)=>(
        editIdx?.type==="inc"&&editIdx.idx===i
          ? <CatEditRow key={`inc-edit-${i}`} initVal={c} onSave={v=>doEdit("inc",i,v)} onCancel={()=>setEditIdx(null)}/>
          : <CatRow    key={`inc-${i}`}       cat={c}     onEdit={()=>setEditIdx({type:"inc",idx:i})} onDelete={()=>doDelete("inc",i)}/>
      ))}
      <CatAddRow onAdd={v=>doAdd("inc",v)} acColor="#16a34a"/>

      <div style={{borderTop:"1px solid #f1f5f9",marginTop:8,paddingTop:16,textAlign:"center"}}>
        <button onClick={()=>{if(!confirm("기본값으로 초기화할까요?"))return;setExpCats(DEFAULT_EXP);setIncCats(DEFAULT_INC);showToast("초기화됨");}}
          style={{background:"none",border:"1px solid #e2e8f0",color:"#94a3b8",borderRadius:8,padding:"8px 16px",fontSize:12,cursor:"pointer"}}>
          🔄 기본값으로 초기화
        </button>
      </div>
      <div style={{textAlign:"center",color:"#cbd5e1",fontSize:11,marginTop:20}}>가계부 {APP_VERSION}</div>
    </div>
  </div>;
}

/* ── 지출 화면 ── */
function ExpPage({expCats,onSave,editData,onCancel,showToast,cardPayDay}){
  const [tab,setTab]=useState(()=>{
    const clip=sessionStorage.getItem("clipParsed");
    return clip?"manual":"manual";
  });
  const [form,setForm]=useState(()=>{
    const clip=sessionStorage.getItem("clipParsed");
    if(clip){ sessionStorage.removeItem("clipParsed"); return JSON.parse(clip); }
    return editData||blankE(expCats[0]);
  });
  const [parsed,setParsed]=useState(()=>!!sessionStorage.getItem("clipParsed"));
  const [paste,setPaste]=useState("");
  const [ps,setPs]=useState("idle");
  const [showDayOverride,setShowDayOverride]=useState(false); // "일자가 달라요" 토글 (기본 숨김)
  const [confirmedChoice,setConfirmedChoice]=useState(null); // 해외결제 "금액 확정" 체크를 사용자가 직접 바꿨을 때만 값이 들어감
  // 해외결제 수정 시 확정 여부: 직접 체크한 값 > 금액을 바꿨으면 확정 > 아니면 기존 상태 유지 (결제월만 바꿔도 확정 처리되지 않게)
  const amountsChanged = !!editData && (
    Number(form.amount||0)!==Number(editData.amount||0) ||
    Number(form.wonBase||0)!==Number(editData.wonBase||0) ||
    Number(form.feeAmount||0)!==Number(editData.feeAmount||0) ||
    Number(form.foreignAmount||0)!==Number(editData.foreignAmount||0));
  const effConfirmed = confirmedChoice!==null ? confirmedChoice
    : editData ? (amountsChanged ? true : editData.confirmed!==false)
    : true;
  const prev=useRef(null);
  useEffect(()=>{if(editData&&editData!==prev.current){setForm(editData);setTab("manual");setConfirmedChoice(null);prev.current=editData;}},[editData]);
  const blue={bg:"#eff6ff",b:"#3b82f6",c:"#2563eb"}, yel={bg:"#fffbeb",b:"#f59e0b",c:"#d97706"};
  const doSave=()=>{
    if(!form.amount||isNaN(form.amount))return showToast("금액을 입력하세요");
    const data={...form,amount:Number(form.amount)};
    if(data.foreignCurrency) data.confirmed = (tab==="manual") ? effConfirmed : false; // 문자파싱 직후 저장=미확정(추정치)
    onSave(data);
    setConfirmedChoice(null);
    setForm(blankE(expCats[0]));setPaste("");setParsed(null);setPs("idle");
  };
  const doParse=async()=>{
    setPs("loading");
    const r = await parseCard(paste);
    if(r.rateError){ setPs("idle"); return showToast("환율 조회 실패 — 금액을 직접 입력해주세요"); }
    if(!r.amount){ setPs("idle"); return showToast("파싱 실패 — 형식을 확인하세요"); }
    setParsed(r);
    setForm(f=>{
      const next={...f, date:r.date||f.date, type:"카드", amount:r.amount, memo:r.memo||"", payDate:computePayDate(r.date||f.date,true,cardPayDay)};
      if(r.foreignCurrency){ next.foreignAmount=r.foreignAmount; next.foreignCurrency=r.foreignCurrency; next.wonBase=r.wonBase; next.feeAmount=r.feeAmount; next.rate=r.rate; }
      return next;
    });
    setPs("done");
    if(r.rateInfo) showToast(`환율 적용: ${r.rateInfo}`);
    setTimeout(()=>setPs("idle"),2000);
  };
  return <div>
    <div style={S.subBar}>
      <button onClick={()=>{setTab("manual");setPaste("");setParsed(null);}} style={{...S.subBtn,...(tab==="manual"?S.subOn:{})}}>✏️ 수동 입력</button>
      <button onClick={()=>setTab("paste")} style={{...S.subBtn,...(tab==="paste"?S.subOn:{})}}>📩 문자 붙여넣기</button>
    </div>
    {tab==="manual"&&<div style={S.form}>
      <div style={S.ft}>{editData?"✏️ 지출 수정":"💸 지출 입력"}</div>
      {form.foreignCurrency&&<div style={{background:"#e0f2fe",borderRadius:12,padding:"14px 16px",border:"1.5px solid #38bdf8",display:"flex",flexDirection:"column",gap:10}}>
        <div style={{fontSize:13,color:"#0369a1",fontWeight:800}}>🌏 해외 결제</div>
        <Row label="외화금액">
          <input type="number" value={form.foreignAmount||""} onChange={e=>{
            const fa=Number(e.target.value)||0;
            if(form.rate){ const wb=Math.round(fa*form.rate); const fee=Math.round(wb*FX_FEE); setForm({...form,foreignAmount:fa,wonBase:wb,feeAmount:fee,amount:wb+fee}); }
            else setForm({...form,foreignAmount:fa});
          }} style={{...S.inp,background:"#fff",minWidth:0}}/>
          <span style={{fontSize:12,color:"#0369a1",marginLeft:4,whiteSpace:"nowrap"}}>{form.foreignCurrency}</span>
        </Row>
        {form.rate&&<div style={{fontSize:11,color:"#64748b"}}>적용 환율 1{form.foreignCurrency}≈{Math.round(form.rate).toLocaleString()}원 (외화금액 고치면 자동 재계산)</div>}
        <Row label="승인금액">
          <input type="number" value={form.wonBase||""} onChange={e=>{const wb=Number(e.target.value)||0;const fee=Math.round(wb*FX_FEE);setForm({...form,wonBase:wb,feeAmount:fee,amount:wb+fee});}} style={{...S.inp,background:"#fff",minWidth:0}}/>
          <span style={{fontSize:12,color:"#0369a1",marginLeft:4}}>원</span>
        </Row>
        <Row label="수수료">
          <input type="number" value={form.feeAmount||""} onChange={e=>{const fee=Number(e.target.value)||0;setForm({...form,feeAmount:fee,amount:(form.wonBase||0)+fee});}} style={{...S.inp,background:"#fff",minWidth:0}}/>
          <span style={{fontSize:12,color:"#0369a1",marginLeft:4}}>원</span>
        </Row>
        <div style={{display:"flex",justifyContent:"space-between",borderTop:"1px solid #bae6fd",paddingTop:8}}>
          <span style={{fontSize:13,color:"#0369a1",fontWeight:700}}>합계(청구금액)</span>
          <span style={{fontSize:16,fontWeight:800,color:"#dc2626"}}>{Number(form.amount||0).toLocaleString()}원</span>
        </div>
        <label style={{display:"flex",alignItems:"center",gap:8,fontSize:12,color:"#0369a1",fontWeight:700,borderTop:"1px solid #bae6fd",paddingTop:8}}>
          <input type="checkbox" checked={effConfirmed} onChange={e=>setConfirmedChoice(e.target.checked)} style={{width:18,height:18}}/>
          금액 확정됨 <span style={{fontWeight:500,color:"#64748b"}}>(해제하면 미확정 목록에 나와요)</span>
        </label>
      </div>}
      <Row label="날짜"><input type="date" value={form.date} onChange={e=>{const dt=e.target.value; if(form.type==="카드") setForm({...form,date:dt,payDate:computePayDate(dt,true,cardPayDay)}); else setForm({...form,date:dt});}} style={S.inp}/></Row>
      <Row label="유형"><Seg items={EXP_TYPES} value={form.type} onChange={v=>{ if(v==="카드"&&!form.payDate) setForm(f=>({...f,type:v,payDate:computePayDate(f.date,true,cardPayDay)})); else setForm({...form,type:v}); }} ac={blue}/></Row>
      {form.type==="카드"&&<>
        <Row label="결제월"><MonthPicker value={form.payDate?form.payDate.slice(0,7):""} onChange={mv=>setForm({...form,payDate:buildPayDate(mv, form.payDate?Number(form.payDate.slice(8,10)):cardPayDay)})} flex={1} align="right"/></Row>
        {!showDayOverride&&<button onClick={()=>setShowDayOverride(true)} style={{alignSelf:"flex-start",background:"none",border:"none",color:"#94a3b8",fontSize:12,cursor:"pointer",padding:0,textDecoration:"underline"}}>일자가 달라요 (기본 {cardPayDay}일)</button>}
        {showDayOverride&&<Row label="일(며칠)"><input type="number" min="1" max="31" placeholder={String(cardPayDay)} value={form.payDate?Number(form.payDate.slice(8,10)):""} onChange={e=>setForm({...form,payDate:buildPayDate(form.payDate?form.payDate.slice(0,7):computePayDate(form.date,true,cardPayDay).slice(0,7), e.target.value)})} style={{...S.inp,minWidth:0}}/></Row>}
      </>}
      <Row label="카테고리"><select value={form.category} onChange={e=>setForm({...form,category:e.target.value})} style={S.inp}>{expCats.map(c=><option key={c}>{c}</option>)}</select></Row>
      <Row label="대상"><Seg items={TARGETS} value={form.target} onChange={v=>setForm({...form,target:v})} ac={yel}/></Row>
      {!form.foreignCurrency&&<Row label="금액"><input type="number" placeholder="숫자만" value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})} style={S.inp}/></Row>}
      <Row label="메모"><input type="text" placeholder="사용처·메모" value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} style={S.inp}/></Row>
      <button onClick={doSave} style={S.saveBtn}>{editData?"수정 저장":"저장"}</button>
      {editData&&<button onClick={onCancel} style={S.cancelBtn}>취소</button>}
    </div>}
    {tab==="paste"&&<div style={S.form}>
      <div style={S.ft}>📩 카드 문자 붙여넣기</div>
      <div style={S.exBox}><div style={S.exL}>하나카드 형식 예시</div><pre style={S.exP}>{"금액 19,000원\n카드 하나2*0*\n사용처 NHN링크\n거래시간 04/24 11:19"}</pre></div>
      {/* 클립보드 붙여넣기 버튼 */}
      <button onClick={async()=>{
        try {
          const text = await navigator.clipboard.readText();
          if(!text) return showToast("클립보드가 비어있어요");
          setPaste(text); setParsed(null);
          const r = await parseCard(text);
          if(r.rateError) return showToast("환율 조회 실패 — 파싱하기 버튼을 눌러주세요");
          if(r.amount){
            setParsed(r);
            setForm(f=>{
              const next={...f,date:r.date||f.date,type:"카드",amount:r.amount,memo:r.memo||"",payDate:computePayDate(r.date||f.date,true,cardPayDay)};
              if(r.foreignCurrency){ next.foreignAmount=r.foreignAmount; next.foreignCurrency=r.foreignCurrency; next.wonBase=r.wonBase; next.feeAmount=r.feeAmount; next.rate=r.rate; }
              return next;
            });
            if(r.rateInfo) showToast(`환율 적용: ${r.rateInfo}`); else showToast("자동 파싱 완료 ✓");
          }
          else showToast("문자를 붙여넣었어요 — 파싱하기 버튼을 눌러주세요");
        } catch(e) { showToast("클립보드 접근 실패 — 아래에 직접 붙여넣기 해주세요"); }
      }} style={{...S.saveBtn,background:"#7c3aed"}}>
        📋 클립보드에서 자동 붙여넣기
      </button>
      <textarea value={paste} onChange={e=>{setPaste(e.target.value);setParsed(null);}} placeholder="또는 여기에 직접 붙여넣기..." style={S.ta}/>
      <button onClick={doParse} disabled={ps==="loading"} style={{...S.saveBtn,background:ps==="done"?"#16a34a":ps==="loading"?"#94a3b8":"#0f766e"}}>
        {ps==="loading"?"⏳ 분석 중...":ps==="done"?"✅ 파싱 완료!":"🔍 파싱하기"}
      </button>
      {parsed&&<div style={S.preview}>
        <div style={{fontSize:13,color:"#2563eb",fontWeight:700}}>✅ 파싱 완료 — 카테고리·대상 선택 후 저장</div>
        {form.foreignCurrency&&<div style={{background:"#e0f2fe",borderRadius:10,padding:"12px",border:"1px solid #7dd3fc",fontSize:12}}>
          <div style={{color:"#0369a1",fontWeight:700,marginBottom:8}}>🌏 해외 결제</div>
          <Row label="외화금액">
            <input type="number" value={form.foreignAmount||""} onChange={e=>{
              const fa=Number(e.target.value)||0;
              if(form.rate){ const wb=Math.round(fa*form.rate); const fee=Math.round(wb*FX_FEE); setForm({...form,foreignAmount:fa,wonBase:wb,feeAmount:fee,amount:wb+fee}); }
              else setForm({...form,foreignAmount:fa});
            }} style={{...S.inp,background:"#fff",minWidth:0}}/>
            <span style={{marginLeft:4,color:"#0369a1",whiteSpace:"nowrap"}}>{form.foreignCurrency}</span>
          </Row>
          {form.rate&&<div style={{fontSize:11,color:"#64748b",marginBottom:4}}>적용 환율 1{form.foreignCurrency}≈{Math.round(form.rate).toLocaleString()}원 (외화금액 고치면 자동 재계산)</div>}
          <Row label="승인금액"><input type="number" value={form.wonBase||""} onChange={e=>{const wb=Number(e.target.value)||0;const fee=Math.round(wb*FX_FEE);setForm({...form,wonBase:wb,feeAmount:fee,amount:wb+fee});}} style={{...S.inp,background:"#fff",minWidth:0}}/><span style={{marginLeft:4,color:"#0369a1"}}>원</span></Row>
          <Row label="수수료"><input type="number" value={form.feeAmount||""} onChange={e=>{const fee=Number(e.target.value)||0;setForm({...form,feeAmount:fee,amount:(form.wonBase||0)+fee});}} style={{...S.inp,background:"#fff",minWidth:0}}/><span style={{marginLeft:4,color:"#0369a1"}}>원</span></Row>
          <div style={{marginTop:8,display:"flex",justifyContent:"space-between",borderTop:"1px solid #bae6fd",paddingTop:8}}>
            <span style={{fontWeight:700,color:"#0369a1"}}>합계(청구금액)</span>
            <span style={{fontWeight:800,color:"#dc2626"}}>{Number(form.amount||0).toLocaleString()}원</span>
          </div>
        </div>}
        <Row label="날짜"><input type="date" value={form.date} onChange={e=>setForm({...form,date:e.target.value,payDate:computePayDate(e.target.value,true,cardPayDay)})} style={S.inp}/></Row>
        <Row label="결제월"><MonthPicker value={form.payDate?form.payDate.slice(0,7):""} onChange={mv=>setForm({...form,payDate:buildPayDate(mv, form.payDate?Number(form.payDate.slice(8,10)):cardPayDay)})} flex={1} align="right"/></Row>
        {!showDayOverride&&<button onClick={()=>setShowDayOverride(true)} style={{alignSelf:"flex-start",background:"none",border:"none",color:"#94a3b8",fontSize:12,cursor:"pointer",padding:0,textDecoration:"underline"}}>일자가 달라요 (기본 {cardPayDay}일)</button>}
        {showDayOverride&&<Row label="일(며칠)"><input type="number" min="1" max="31" placeholder={String(cardPayDay)} value={form.payDate?Number(form.payDate.slice(8,10)):""} onChange={e=>setForm({...form,payDate:buildPayDate(form.payDate?form.payDate.slice(0,7):computePayDate(form.date,true,cardPayDay).slice(0,7), e.target.value)})} style={{...S.inp,minWidth:0}}/></Row>}
        {!form.foreignCurrency&&<Row label="금액"><input type="number" value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})} style={S.inp}/></Row>}
        <Row label="사용처"><input type="text" value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} style={S.inp}/></Row>
        <Row label="카테고리"><select value={form.category} onChange={e=>setForm({...form,category:e.target.value})} style={S.inp}>{expCats.map(c=><option key={c}>{c}</option>)}</select></Row>
        <Row label="대상"><Seg items={TARGETS} value={form.target} onChange={v=>setForm({...form,target:v})} ac={yel}/></Row>
        <button onClick={doSave} style={S.saveBtn}>저장</button>
      </div>}
    </div>}
  </div>;
}

/* ── 수입 화면 ── */
function IncPage({incCats,onSave,editData,onCancel,showToast}){
  const [form,setForm]=useState(editData||blankI(incCats[0]));
  const prev=useRef(null);
  useEffect(()=>{if(editData&&editData!==prev.current){setForm(editData);prev.current=editData;}},[editData]);
  const grn={bg:"#f0fdf4",b:"#22c55e",c:"#16a34a"};
  const doSave=()=>{if(!form.amount||isNaN(form.amount))return showToast("금액을 입력하세요");onSave({...form,amount:Number(form.amount)});setForm(blankI(incCats[0]));};
  return <div style={S.form}>
    <div style={S.ft}>{editData?"✏️ 수입 수정":"💰 수입 입력"}</div>
    <Row label="날짜"><input type="date" value={form.date} onChange={e=>setForm({...form,date:e.target.value})} style={S.inp}/></Row>
    <Row label="유형"><Seg items={INC_TYPES} value={form.type} onChange={v=>setForm({...form,type:v})} ac={grn}/></Row>
    <Row label="카테고리"><Seg items={incCats} value={form.category} onChange={v=>setForm({...form,category:v})} ac={grn}/></Row>
    <Row label="금액"><input type="number" placeholder="숫자만" value={form.amount} onChange={e=>setForm({...form,amount:e.target.value})} style={S.inp}/></Row>
    <Row label="메모"><input type="text" placeholder="출처·메모" value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} style={S.inp}/></Row>
    <button onClick={doSave} style={{...S.saveBtn,background:"#16a34a"}}>{editData?"수정 저장":"저장"}</button>
    {editData&&<button onClick={onCancel} style={S.cancelBtn}>취소</button>}
  </div>;
}

/* ── 메인 ── */
export default function App(){
  const [records, setRecords] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expCats, setExpCats] = useState(DEFAULT_EXP);
  const [incCats, setIncCats] = useState(DEFAULT_INC);
  const [catLoaded, setCatLoaded] = useState(false);
  const [page,    setPage]    = useState("dashboard");
  const [iMode,   setIMode]   = useState("expense");
  const [editRec, setEditRec] = useState(null);
  const [fMonth,  setFMonth]  = useState(()=>{const n=new Date();return`${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,"0")}`;});
  const [fRange,  setFRange]  = useState("month"); // month|range|all
  const [fFrom,   setFFrom]   = useState(()=>{const n=new Date();return`${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,"0")}`;});
  const [fTo,     setFTo]     = useState(()=>{const n=new Date();return`${n.getFullYear()}-${String(n.getMonth()+1).padStart(2,"0")}`;});
  const [fTarget, setFTarget] = useState("전체");
  const [fType,   setFType]   = useState("전체");
  const [fMode,   setFMode]   = useState("전체");
  const [fSearch, setFSearch] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [fMinAmt, setFMinAmt] = useState(""); // 금액 이상만 보기 (만원 단위)
  // 제외하고 보기: 대상/유형/카테고리 제외 + N만원 이상 제외
  const [exTarget, setExTarget] = useState([]);
  const [exType,   setExType]   = useState([]);
  const [exCat,    setExCat]    = useState([]);
  const toggleIn = (arr,setArr,v) => setArr(arr.includes(v)?arr.filter(x=>x!==v):[...arr,v]);
  const [clipPopup, setClipPopup] = useState(null); // 클립보드 파싱 팝업 데이터
  const [toast,   setToast]   = useState("");
  const [balances, setBalances] = useState([]);
  const [startBalance, setStartBalanceState] = useState(null); // {amount, date}

  // Firestore 실시간 구독 - 거래 내역
  useEffect(()=>{
    const q = query(collection(db,"records"));
    const unsub = onSnapshot(q, snap=>{
      setRecords(snap.docs.map(d=>({...d.data(), id:d.id})));
      setLoading(false);
    });
    return unsub;
  },[]);

  // Firestore 실시간 구독 - 잔고 기록
  useEffect(()=>{
    const q = query(collection(db,"balances"));
    const unsub = onSnapshot(q, snap=>{
      setBalances(snap.docs.map(d=>({...d.data(), id:d.id})));
    });
    return unsub;
  },[]);

  // Firestore 실시간 구독 - 시작 잔고 (단일 문서: settings/balanceStart)
  useEffect(()=>{
    const ref = doc(db,"settings","balanceStart");
    const unsub = onSnapshot(ref, snap=>{
      setStartBalanceState(snap.exists()?snap.data():null);
    });
    return unsub;
  },[]);
  const setStartBalance=(amount,date)=>{
    setDoc(doc(db,"settings","balanceStart"), {amount:Number(amount), date});
  };

  // Firestore 실시간 구독 - 카드 결제일(매달 며칠) 설정
  const [cardPayDay, setCardPayDayState] = useState(25);
  useEffect(()=>{
    const ref = doc(db,"settings","cardConfig");
    const unsub = onSnapshot(ref, snap=>{
      if(snap.exists() && snap.data().payDay) setCardPayDayState(snap.data().payDay);
    });
    return unsub;
  },[]);
  const setCardPayDay=day=>setDoc(doc(db,"settings","cardConfig"), {payDay:Number(day)});

  // Firestore 실시간 구독 - 결제월별 예외 (예: "2026-10"월 결제분은 6일) - 공휴일 등으로 밀린 달만 한 번에 보정
  // 중복 항목 "중복 아님" 처리 목록 (settings/dupIgnore): [{key,count,label}]
  const [dupIgnore, setDupIgnoreState] = useState([]);
  useEffect(()=>{
    const ref = doc(db,"settings","dupIgnore");
    const unsub = onSnapshot(ref, snap=>{ setDupIgnoreState(snap.exists()?(snap.data().list||[]):[]); });
    return unsub;
  },[]);
  const setDupIgnore = list => setDoc(doc(db,"settings","dupIgnore"), {list});

  // 고정비 "이번 달만 제외" 목록 (settings/fixedSkip): [{core, month}] - 해당 월에만 유효
  const [fixedSkip, setFixedSkipState] = useState([]);
  useEffect(()=>{
    const ref = doc(db,"settings","fixedSkip");
    const unsub = onSnapshot(ref, snap=>{ setFixedSkipState(snap.exists()?(snap.data().list||[]):[]); });
    return unsub;
  },[]);
  const curMonthKey = todayStr().slice(0,7);
  const skipNow = fixedSkip.filter(x=>x.month===curMonthKey);
  const skippedNow = skipNow.map(x=>x.core); // 이번 달 후보에서 빠지는 이름 (화면에 숨긴 것 포함)
  const saveSkip = list => setDoc(doc(db,"settings","fixedSkip"), {list});
  const addSkip = (core,hidden=false) => saveSkip([...skipNow.filter(x=>x.core!==core),{core,month:curMonthKey,hidden}]);
  const removeSkip = core => saveSkip(skipNow.filter(x=>x.core!==core));

  // 고정비 후보에서 제외한 이름 목록 (settings/fixedExclude)
  const [fixedExclude, setFixedExcludeState] = useState([]);
  useEffect(()=>{
    const ref = doc(db,"settings","fixedExclude");
    const unsub = onSnapshot(ref, snap=>{ setFixedExcludeState(snap.exists()?(snap.data().list||[]):[]); });
    return unsub;
  },[]);
  const setFixedExclude = list => setDoc(doc(db,"settings","fixedExclude"), {list});

  const [payDayOverrides, setPayDayOverridesState] = useState({});
  useEffect(()=>{
    const ref = doc(db,"settings","payDayOverrides");
    const unsub = onSnapshot(ref, snap=>{
      setPayDayOverridesState(snap.exists()?(snap.data().map||{}):{});
    });
    return unsub;
  },[]);
  const setMonthOverride=(month,day)=>{
    const next={...payDayOverrides};
    if(day) next[month]=Number(day); else delete next[month];
    setDoc(doc(db,"settings","payDayOverrides"), {map:next});
  };

  // 대시보드/잔고 공용 - 카드는 결제일(월별 예외 반영) 기준, 그 외는 거래일 기준
  const effDate = r => {
    if(r.type!=="카드" || !r.payDate) return r.date;
    const month = r.payDate.slice(0,7);
    const override = (payDayOverrides||{})[month];
    if(override) return buildPayDate(month, override);
    return r.payDate;
  };
  const autoBalance = (()=>{
    if(!startBalance) return null;
    const t = todayStr();
    let bal = Number(startBalance.amount)||0;
    records.forEach(r=>{
      const d = effDate(r);
      if(!d || d < startBalance.date || d > t) return;
      bal += (r.mode==="income" ? Number(r.amount||0) : -Number(r.amount||0));
    });
    return bal;
  })();
  const upcomingCard = (()=>{
    const t = todayStr();
    const byMonth = {};
    records.forEach(r=>{
      if(r.type!=="카드"||r.mode!=="expense") return;
      const d = effDate(r);
      if(!d || d <= t) return; // 아직 안 빠진 미래 결제건만
      const mo = d.slice(0,7);
      byMonth[mo] = (byMonth[mo]||0) + Number(r.amount||0);
    });
    const months = Object.entries(byMonth).sort(([a],[b])=>a<b?-1:1).map(([month,total])=>({month,total}));
    const total = months.reduce((s,m)=>s+m.total,0);
    return { total, months, nextMonth: months[0]?months[0].month:null };
  })();

  const fixedCandidates = computeFixedCandidates(records, [...fixedExclude, ...skippedNow], new Date());
  // "제외한 항목" 화면에 보이는 목록: 이번 달 제외(숨기지 않은 것) + 예전에 계속 제외로 저장된 것
  const excludedItems = [
    ...skipNow.filter(x=>!x.hidden).map(x=>({core:x.core,legacy:false})),
    ...fixedExclude.map(core=>({core,legacy:true})),
  ];

  // 결제 완료 카드: 결제일(월별 예외 반영)이 오늘 이전인 카드지출을 결제월별로 묶음 (잔고 계산과 같은 기준, 최근 3개월)
  const paidCard = (()=>{
    const t = todayStr();
    const byMonth = {};
    records.forEach(r=>{
      if(r.type!=="카드"||r.mode!=="expense") return;
      if(!r.payDate) return; // 결제일이 지정된 카드건만 (결제일 기능 이전의 옛 기록은 제외). 시작잔고 날짜와 무관하게 이력 표시
      const d = effDate(r);
      if(!d || d>t) return;
      const mo = d.slice(0,7);
      if(!byMonth[mo]) byMonth[mo] = {month:mo,total:0,dates:new Set(),items:[]};
      byMonth[mo].total += Number(r.amount||0);
      byMonth[mo].dates.add(d);
      byMonth[mo].items.push(r);
    });
    return Object.values(byMonth).sort((a,b)=>a.month<b.month?1:-1).slice(0,3)
      .map(m=>({...m,dates:[...m.dates].sort(),items:m.items.sort((a,b)=>a.date<b.date?-1:1)}));
  })();

  // 당월/전월, 당일/전일 지출 (구매일 기준)
  const spendStats = (()=>{
    const t = new Date();
    const y=t.getFullYear(), m=t.getMonth();
    const thisMonth = `${y}-${String(m+1).padStart(2,"0")}`;
    const pm = new Date(y, m-1, 1);
    const prevMonth = `${pm.getFullYear()}-${String(pm.getMonth()+1).padStart(2,"0")}`;
    const todayD = todayStr();
    const todayDay = t.getDate();
    const daysInPrevMonth = new Date(pm.getFullYear(), pm.getMonth()+1, 0).getDate();
    const cutoffDay = Math.min(todayDay, daysInPrevMonth); // 전월도 "오늘과 같은 날짜"까지만 비교
    const yd = new Date(t); yd.setDate(yd.getDate()-1);
    const yestD = `${yd.getFullYear()}-${String(yd.getMonth()+1).padStart(2,"0")}-${String(yd.getDate()).padStart(2,"0")}`;
    // 주간(월요일 시작): 이번 주 월~오늘 vs 전주 월~같은 요일
    const dstr = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
    const offset = (t.getDay()+6)%7; // 월=0 ... 일=6
    const wkStart = new Date(t); wkStart.setDate(t.getDate()-offset);
    const pwStart = new Date(wkStart); pwStart.setDate(wkStart.getDate()-7);
    const pwEnd = new Date(pwStart); pwEnd.setDate(pwStart.getDate()+offset);
    const wkStartD=dstr(wkStart), pwStartD=dstr(pwStart), pwEndD=dstr(pwEnd);
    const dowName = ["일","월","화","수","목","금","토"][t.getDay()];
    let curWeek=0, preWeek=0;
    let curMonth=0, preMonth=0, curDay=0, preDay=0;
    records.forEach(r=>{
      if(r.mode!=="expense"||!r.date||r.excluded) return;
      const amt=Number(r.amount||0);
      if(r.date>=wkStartD && r.date<=todayD) curWeek+=amt;
      if(r.date>=pwStartD && r.date<=pwEndD) preWeek+=amt;
      if(r.date.startsWith(thisMonth) && Number(r.date.slice(8,10))<=todayDay) curMonth+=amt;
      if(r.date.startsWith(prevMonth) && Number(r.date.slice(8,10))<=cutoffDay) preMonth+=amt;
      if(r.date===todayD) curDay+=amt;
      if(r.date===yestD) preDay+=amt;
    });
    return { curMonth, preMonth, curDay, preDay, cutoffDay, curWeek, preWeek, dowName };
  })();

  // 최근 6개월 카드 사용량 (구매일 기준, 대시보드 막대그래프용)
  const cardMonthly = (()=>{
    const t = new Date();
    const months = [];
    for(let i=5;i>=0;i--){
      const d = new Date(t.getFullYear(), t.getMonth()-i, 1);
      months.push(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`);
    }
    const totals = months.map(m=>({
      month: m,
      total: records.filter(r=>r.mode==="expense"&&r.type==="카드"&&!r.excluded&&r.date&&r.date.startsWith(m)).reduce((s,r)=>s+Number(r.amount||0),0)
    }));
    return totals;
  })();

  // Firestore 실시간 구독 - 카테고리 (단일 문서: settings/categories)
  useEffect(()=>{
    const ref = doc(db,"settings","categories");
    const unsub = onSnapshot(ref, snap=>{
      if(snap.exists()){
        const d = snap.data();
        if(Array.isArray(d.expCats) && d.expCats.length>0) setExpCats(d.expCats);
        if(Array.isArray(d.incCats) && d.incCats.length>0) setIncCats(d.incCats);
      } else {
        // 문서 없으면 기본값으로 최초 생성 (localStorage 마이그레이션 포함)
        const migExp = loadArr("mb7_exp", DEFAULT_EXP);
        const migInc = loadArr("mb7_inc", DEFAULT_INC);
        setDoc(ref, { expCats: migExp, incCats: migInc });
      }
      setCatLoaded(true);
    });
    return unsub;
  },[]);

  // 카테고리 변경 시 Firestore에 저장 (최초 로드 후에만)
  useEffect(()=>{ if(catLoaded) setDoc(doc(db,"settings","categories"), { expCats, incCats }); },[expCats, incCats]);

  // 앱 포커스 시 클립보드 자동 감지
  useEffect(()=>{
    const checkClipboard = async () => {
      try {
        if(!document.hasFocus()) return;
        const text = await navigator.clipboard.readText();
        if(!text || text.length < 10) return;
        const parsed = parseCard(text);
        if(!parsed.amount) return;
        // 이미 팝업 떠 있으면 무시
        setClipPopup(prev => {
          if(prev?.rawText === text) return prev;
          return { rawText: text, ...parsed };
        });
      } catch(e) { /* 권한 없으면 무시 */ }
    };
    // 앱 포커스될 때마다 체크
    window.addEventListener("focus", checkClipboard);
    document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="visible") checkClipboard(); });
    return ()=>{ window.removeEventListener("focus", checkClipboard); };
  },[]);

  const showToast=msg=>{setToast(msg);setTimeout(()=>setToast(""),2200);};

  // Firestore는 undefined 필드를 거부하므로 저장 직전에 항상 제거 (해외결제 아닐 때 foreignAmount 등이 undefined로 섞여 들어가 저장이 막히는 걸 방지)
  const clean=obj=>{ const o={}; for(const k in obj) if(obj[k]!==undefined) o[k]=obj[k]; return o; };

  const handleSave=async data=>{
    const clean_data = clean(data);
    if(editRec){
      await updateDoc(doc(db,"records",editRec.id), clean_data);
      showToast("수정 완료 ✓");
    } else {
      await addDoc(collection(db,"records"), {...clean_data, createdAt: Date.now()});
      showToast("저장 완료 ✓");
    }
    setEditRec(null); setPage("home");
  };

  const handleDel=id=>{
    deleteDoc(doc(db,"records",id)).then(()=>showToast("삭제됨")).catch(()=>showToast("삭제 실패"));
  };

  const confirmForeign=(id, patch)=>{
    const clean_data = clean({...patch, confirmed:true});
    updateDoc(doc(db,"records",id), clean_data).then(()=>showToast("확정됨")).catch(()=>showToast("확정 실패"));
  };

  const markAllForeignUnconfirmed=()=>{
    const targets = records.filter(r=>r.foreignCurrency && r.confirmed!==true);
    if(targets.length===0) return showToast("이미 다 확정됨/미확정 상태예요");
    targets.forEach(r=>updateDoc(doc(db,"records",r.id), {confirmed:false}));
    showToast(`${targets.length}건 미확정으로 전환됨`);
  };

  // 고정비 일괄 입력 (카드는 결제일 자동계산)
  const saveFixed = items => {
    const base = Date.now();
    Promise.all(items.map((it,i)=>{
      const rec = {...it, createdAt: base+i};
      if(rec.type==="카드") rec.payDate = computePayDate(rec.date,true,cardPayDay);
      return addDoc(collection(db,"records"), clean(rec));
    })).then(()=>showToast(`${items.length}건 입력됨`)).catch(()=>showToast("입력 실패"));
  };

  const handleAddBalance=(data)=>{
    addDoc(collection(db,"balances"), {...data, createdAt: Date.now()});
    showToast("잔고 기록됨");
  };
  const handleDelBalance=id=>{
    deleteDoc(doc(db,"balances",id)).then(()=>showToast("삭제됨")).catch(()=>showToast("삭제 실패"));
  };

  // 건별 합산제외 토글: 목록에는 남고 합계/통계에서만 빠짐 (잔고·카드결제·고정비 계산은 그대로)
  const toggleExclude=r=>{
    updateDoc(doc(db,"records",r.id),{excluded:!r.excluded})
      .then(()=>showToast(r.excluded?"합산에 다시 포함됨":"합산에서 제외됨"))
      .catch(()=>showToast("실패"));
  };

  const startEdit=r=>{setEditRec(r);setIMode(r.mode||"expense");setPage("input");};

  const sorted  =[...records].sort((a,b)=>{
    if(b.date!==a.date) return b.date>a.date?1:-1;
    return (b.createdAt||0)-(a.createdAt||0); // 같은 날짜면 최신 입력 순
  });
  const filtered=sorted.filter(r=>{
    const kw  = fSearch.trim().toLowerCase();
    const tm  = fTarget==="전체"||r.target===fTarget;
    const tym = fType==="전체"||r.type===fType;
    const mm2 = fMode==="전체"||(fMode==="지출"?r.mode==="expense":r.mode==="income");
    const sm  = !kw || (r.memo||"").toLowerCase().includes(kw)||(r.category||"").toLowerCase().includes(kw)||(r.type||"").toLowerCase().includes(kw);
    // 기간 탭(당월/기간/전체)은 검색어가 있어도 항상 적용: 검색은 선택한 기간 안에서만
    let dm = true;
    if(fRange==="month") dm = !!r.date?.startsWith(fMonth);
    else if(fRange==="range") dm = r.date>=fFrom+"-01" && r.date<=fTo+"-31";
    // fRange==="all" → dm=true
    const ex = exTarget.includes(r.target) || exType.includes(r.type) || exCat.includes(r.category);
    const minWon = Number(fMinAmt)>0 ? Number(fMinAmt)*10000 : 0;
    const am = minWon===0 || Number(r.amount||0)>=minWon;
    return dm&&tm&&tym&&mm2&&sm&&am&&!ex;
  });
  const exCount = exTarget.length+exType.length+exCat.length;
  const activeFilters=[fTarget,fType,fMode].filter(v=>v!=="전체").length + exCount + (Number(fMinAmt)>0?1:0);
  // 건별 "합산제외"(excluded) 표시한 거래는 목록에는 보이지만 합계에서는 뺌
  const inclF   =filtered.filter(r=>!r.excluded);
  const income  =inclF.filter(r=>r.mode==="income") .reduce((s,r)=>s+Number(r.amount||0),0);
  const expense =inclF.filter(r=>r.mode==="expense").reduce((s,r)=>s+Number(r.amount||0),0);
  const exclF   =filtered.filter(r=>r.excluded);
  const exclExp =exclF.filter(r=>r.mode==="expense").reduce((s,r)=>s+Number(r.amount||0),0);
  const exclInc =exclF.filter(r=>r.mode==="income") .reduce((s,r)=>s+Number(r.amount||0),0);
  const sortedIncl=sorted.filter(r=>!r.excluded);
  const mRecs=sortedIncl.filter(r=>r.date?.startsWith(fMonth));
  const csvMonth=sorted.filter(r=>r.date?.startsWith(fMonth)); // CSV는 제외 건도 포함(제외 열 표시)
  const mExp=mRecs.filter(r=>r.mode==="expense"), mInc=mRecs.filter(r=>r.mode==="income");
  const mET=mExp.reduce((s,r)=>s+Number(r.amount),0), mIT=mInc.reduce((s,r)=>s+Number(r.amount),0);
  const cStat=expCats.map(c=>({l:c,t:mExp.filter(r=>r.category===c).reduce((s,r)=>s+Number(r.amount),0)})).filter(x=>x.t>0).sort((a,b)=>b.t-a.t);
  const tStat=TARGETS.map(t=>({l:t,t:mExp.filter(r=>r.target===t).reduce((s,r)=>s+Number(r.amount),0)}));
  const iStat=incCats.map(c=>({l:c,t:mInc.filter(r=>r.category===c).reduce((s,r)=>s+Number(r.amount),0)})).filter(x=>x.t>0);

  const tc=r=>{
    if(r.mode==="income")return{bg:"#f0fdf4",c:"#16a34a",b:"#86efac"};
    if(r.type==="카드")  return{bg:"#eff6ff",c:"#2563eb",b:"#93c5fd"};
    if(r.type==="현금")  return{bg:"#fffbeb",c:"#d97706",b:"#fcd34d"};
    if(r.type==="은행")  return{bg:"#f5f3ff",c:"#7c3aed",b:"#c4b5fd"};
    return{bg:"#f1f5f9",c:"#64748b",b:"#cbd5e1"};
  };

  /* 설정 페이지 */
  if(loading||!catLoaded) return <div style={{display:"flex",alignItems:"center",justifyContent:"center",minHeight:"100vh",fontSize:16,color:"#94a3b8"}}>불러오는 중...</div>;
  if(page==="dashboard") return <DashboardPage autoBalance={autoBalance} startBalance={startBalance} upcomingCard={upcomingCard} paidCard={paidCard} fixedInfo={{total:fixedCandidates.length,pending:fixedCandidates.filter(c=>!c.done).length}} spendStats={spendStats} cardMonthly={cardMonthly} onEnter={()=>setPage("home")} onSetupBalance={()=>setPage("balance")} onOpenFixed={()=>setPage("fixed")}/>;
  if(page==="settings") return <SettingsPage expCats={expCats} setExpCats={setExpCats} incCats={incCats} setIncCats={setIncCats} onBack={()=>setPage("home")} showToast={showToast} records={records} handleDel={handleDel} cardPayDay={cardPayDay} setCardPayDay={setCardPayDay} payDayOverrides={payDayOverrides} setMonthOverride={setMonthOverride} confirmForeign={confirmForeign} markAllForeignUnconfirmed={markAllForeignUnconfirmed} dupIgnore={dupIgnore} setDupIgnore={setDupIgnore}/>;
  if(page==="upload")   return <UploadPage onImport={async rows=>{ for(const r of rows){ const {id:_,...data}=r; await addDoc(collection(db,"records"),data); } showToast(`${rows.length}건 가져오기 완료 ✓`); setPage("home"); }} onBack={()=>setPage("home")} showToast={showToast}/>;
  if(page==="balance")  return <BalancePage balances={balances} onAdd={handleAddBalance} onDel={handleDelBalance} onBack={()=>setPage("home")} records={records} startBalance={startBalance} setStartBalance={setStartBalance} payDayOverrides={payDayOverrides}/>;
  if(page==="fixed") return <FixedPage candidates={fixedCandidates} excludedItems={excludedItems} onSave={saveFixed} onSkip={core=>addSkip(core)} onRestore={it=>{ if(it.legacy) setFixedExclude(fixedExclude.filter(c=>c!==it.core)); else removeSkip(it.core); }} onHide={it=>{ if(it.legacy) setFixedExclude(fixedExclude.filter(c=>c!==it.core)); addSkip(it.core,true); }} onBack={()=>setPage("dashboard")}/>;
  if(page==="calendar") return <CalendarPage records={records} onBack={()=>setPage("home")} onEdit={r=>{setEditRec(r);setIMode(r.mode||"expense");setPage("input");}}/>;

  return <div style={S.root}>
    <header style={S.header}>
      <div onClick={()=>setPage("dashboard")} style={{display:"flex",alignItems:"center",gap:8,cursor:"pointer"}}>
        <div style={S.logo}>₩</div>
        <span style={{fontSize:18,fontWeight:800,letterSpacing:-0.5,color:"#1e293b"}}>가계부</span>
      </div>
      <div style={{display:"flex",gap:4}}>
        <button onClick={()=>setPage("calendar")} style={{background:"none",border:"none",fontSize:20,cursor:"pointer",color:"#94a3b8"}}>📅</button>
        <button onClick={()=>setPage("balance")}  style={{background:"none",border:"none",fontSize:20,cursor:"pointer",color:"#94a3b8"}}>🏦</button>
        <button onClick={()=>setPage("upload")}   style={{background:"none",border:"none",fontSize:20,cursor:"pointer",color:"#94a3b8"}}>📂</button>
        <button onClick={()=>setPage("settings")} style={{background:"none",border:"none",fontSize:20,cursor:"pointer",color:"#94a3b8",position:"relative"}}>
          ⚙️
          {records.filter(r=>r.foreignCurrency&&r.confirmed===false).length>0&&<span style={{position:"absolute",top:-2,right:-2,background:"#dc2626",color:"#fff",borderRadius:"50%",width:14,height:14,fontSize:9,display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700}}>{records.filter(r=>r.foreignCurrency&&r.confirmed===false).length}</span>}
        </button>
      </div>
    </header>

    {/* 홈 */}
    {page==="home"&&<>
      {/* 기간 탭 */}
      <div style={{display:"flex",background:"#fff",borderBottom:"1px solid #f1f5f9"}}>
        {[["month","당월"],["range","기간"],["all","전체"]].map(([key,label])=>(
          <button key={key} onClick={()=>setFRange(key)} style={{flex:1,padding:"10px 4px",background:"none",border:"none",fontSize:13,cursor:"pointer",fontWeight:700,color:fRange===key?"#2563eb":"#94a3b8",borderBottom:fRange===key?"2px solid #2563eb":"2px solid transparent"}}>{label}</button>
        ))}
      </div>
      {/* 기간 상세 */}
      <div style={{padding:"8px 14px",background:"#fff",borderBottom:"1px solid #f1f5f9",display:"flex",gap:8,alignItems:"center"}}>
        {fRange==="month"&&<MonthPicker value={fMonth} onChange={setFMonth} flex={2}/>}
        {fRange==="range"&&<><MonthPicker value={fFrom} onChange={setFFrom} flex={1}/><span style={{color:"#94a3b8",fontSize:13}}>~</span><MonthPicker value={fTo} onChange={setFTo} flex={1} align="right"/></>}
        {fRange==="all"&&<span style={{fontSize:13,color:"#94a3b8",flex:1}}>전체 기간</span>}
      </div>
      {/* 검색 + 필터 버튼 */}
      <div style={{padding:"8px 14px",background:"#fff",borderBottom:"1px solid #f1f5f9",display:"flex",gap:8}}>
        <div style={{display:"flex",alignItems:"center",background:"#f8fafc",border:"1.5px solid #e2e8f0",borderRadius:10,padding:"8px 12px",gap:8,flex:1}}>
          <span style={{fontSize:15,color:"#94a3b8"}}>🔍</span>
          <input
            type="text"
            placeholder="메모·카테고리·유형 검색"
            value={fSearch}
            onChange={e=>setFSearch(e.target.value)}
            onInput={e=>setFSearch(e.target.value)}
            style={{flex:1,border:"none",background:"none",fontSize:14,color:"#1e293b",outline:"none"}}
          />
          {fSearch&&<button onClick={()=>setFSearch("")} style={{background:"none",border:"none",color:"#94a3b8",cursor:"pointer",fontSize:16,padding:0,lineHeight:1}}>✕</button>}
        </div>
        <button onClick={()=>setShowFilter(f=>!f)} style={{background:activeFilters>0?"#2563eb":"#f8fafc",border:"1.5px solid #e2e8f0",borderRadius:10,padding:"0 12px",color:activeFilters>0?"#fff":"#64748b",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>
          🎚️{activeFilters>0?` ${activeFilters}`:""}
        </button>
      </div>
      {/* 필터 패널 */}
      {showFilter&&<div style={{background:"#f8fafc",borderBottom:"1px solid #f1f5f9",padding:"12px 14px",display:"flex",flexDirection:"column",gap:10}}>
        {[["구분",["전체","지출","수입"],fMode,setFMode,"#2563eb"],["유형",["전체","카드","현금","은행"],fType,setFType,"#7c3aed"],["대상",["전체",...TARGETS],fTarget,setFTarget,"#f59e0b"]].map(([label,opts,val,setter,color])=>(
          <div key={label} style={{display:"flex",alignItems:"center",gap:8}}>
            <span style={{fontSize:12,color:"#64748b",minWidth:36,fontWeight:600}}>{label}</span>
            <div style={{display:"flex",gap:6,flex:1}}>
              {opts.map(v=><button key={v} onClick={()=>setter(v)} style={{flex:1,padding:"6px 4px",borderRadius:8,fontSize:12,fontWeight:600,cursor:"pointer",border:val===v?`1.5px solid ${color}`:"1.5px solid #e2e8f0",background:val===v?color+"11":"#fff",color:val===v?color:"#94a3b8"}}>{v}</button>)}
            </div>
          </div>
        ))}
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          <span style={{fontSize:12,color:"#64748b",minWidth:36,fontWeight:600}}>금액</span>
          <input type="number" inputMode="decimal" min="0" step="any" placeholder="예: 10" value={fMinAmt} onChange={e=>setFMinAmt(e.target.value)} style={{width:90,padding:"6px 8px",borderRadius:8,border:Number(fMinAmt)>0?"1.5px solid #2563eb":"1.5px solid #e2e8f0",fontSize:13,textAlign:"right",boxSizing:"border-box"}}/>
          <span style={{fontSize:12,color:"#64748b"}}>만원 이상만 보기</span>
        </div>
        {/* 제외하고 보기 */}
        <div style={{borderTop:"1px dashed #e2e8f0",paddingTop:10,display:"flex",flexDirection:"column",gap:8}}>
          <div style={{fontSize:12,fontWeight:800,color:"#dc2626"}}>🚫 제외하고 보기 <span style={{fontWeight:500,color:"#94a3b8"}}>(누르면 빼고 합계·목록 계산)</span></div>
          {[["대상",TARGETS,exTarget,setExTarget],["유형",EXP_TYPES,exType,setExType],["카테고리",[...new Set([...expCats,...incCats])],exCat,setExCat]].map(([label,opts,arr,setArr])=>(
            <div key={label} style={{display:"flex",alignItems:"flex-start",gap:8}}>
              <span style={{fontSize:12,color:"#64748b",minWidth:44,fontWeight:600,paddingTop:5}}>{label}</span>
              <div style={{display:"flex",gap:6,flexWrap:"wrap",flex:1}}>
                {opts.map(v=>{const on=arr.includes(v); return <button key={v} onClick={()=>toggleIn(arr,setArr,v)} style={{padding:"5px 10px",borderRadius:8,fontSize:12,fontWeight:600,cursor:"pointer",border:on?"1.5px solid #dc2626":"1.5px solid #e2e8f0",background:on?"#fef2f2":"#fff",color:on?"#dc2626":"#94a3b8",textDecoration:on?"line-through":"none"}}>{v}</button>;})}
              </div>
            </div>
          ))}
        </div>
        <button onClick={()=>{setFTarget("전체");setFType("전체");setFMode("전체");setExTarget([]);setExType([]);setExCat([]);setFMinAmt("");}} style={{background:"none",border:"1px solid #e2e8f0",borderRadius:8,padding:"6px",fontSize:12,color:"#94a3b8",cursor:"pointer"}}>🔄 필터 초기화</button>
      </div>}
      <div style={S.sumRow}>
        {[["수입",income,"#22c55e","#16a34a"],["지출",expense,"#ef4444","#dc2626"],["잔액",income-expense,"#3b82f6",income-expense>=0?"#2563eb":"#dc2626"]].map(([l,v,bc,tc2])=>(
          <div key={l} style={{...S.sumCard,borderTop:`3px solid ${bc}`}}>
            <div style={{fontSize:11,color:"#94a3b8",marginBottom:5,fontWeight:500}}>{l}</div>
            <div style={{fontSize:fmtM(v).length>8?13:16,fontWeight:800,color:tc2}}>{fmtM(v)}</div>
          </div>
        ))}
      </div>
      <div style={S.listArea}>
        <div style={{display:"flex",justifyContent:"space-between",padding:"4px 2px",alignItems:"center"}}>
          <span style={{fontSize:12,color:"#94a3b8"}}>
            {filtered.length}건
            {fSearch && <span style={{color:"#2563eb",fontWeight:600}}> "{fSearch}" 검색</span>}
            {fRange==="month"&&<span style={{color:"#475569"}}> ({fMonth})</span>}
            {fRange==="range"&&<span style={{color:"#475569"}}> ({fFrom}~{fTo})</span>}
            {fRange==="all"&&<span style={{color:"#475569"}}> (전체 기간)</span>}
            {Number(fMinAmt)>0&&<span style={{color:"#2563eb",fontWeight:600}}> · {fMinAmt}만원 이상</span>}
            {exCount>0&&<span style={{color:"#dc2626",fontWeight:600}}> · 제외 {exCount}개 적용중</span>}
            {exclF.length>0&&<span style={{color:"#b45309",fontWeight:600}}> · 합산제외 {exclF.length}건({[exclExp>0&&`지출 ${fmtM(exclExp)}`,exclInc>0&&`수입 ${fmtM(exclInc)}`].filter(Boolean).join(", ")})</span>}
          </span>
          <span style={{fontSize:13,color:"#dc2626",fontWeight:700}}>지출합계 {fmt(expense)}</span>
        </div>
        {filtered.length===0&&<div style={S.empty}><div style={{fontSize:36,marginBottom:8}}>{fSearch?"🔍":"🗒️"}</div><div>{fSearch?`"${fSearch}" 검색 결과 없음`:"내역이 없어요"}</div></div>}
        {filtered.map(r=>{const t=tc(r);return (<div key={r.id} style={{...S.card,opacity:r.excluded?0.5:1}}>
          <div style={S.cDate}><div style={{fontSize:20,fontWeight:800,lineHeight:1,color:"#1e293b"}}>{fmtD(r.date).split("/")[1]}</div><div style={{fontSize:11,color:"#94a3b8",marginTop:2}}>{fmtD(r.date).split("/")[0]}월</div></div>
          <div style={{flex:1,overflow:"hidden"}}>
            <div style={{display:"flex",gap:4,flexWrap:"wrap",marginBottom:5}}>
              <span style={{...S.badge,background:r.mode==="income"?"#f0fdf4":"#fef2f2",color:r.mode==="income"?"#16a34a":"#dc2626",border:`1px solid ${r.mode==="income"?"#86efac":"#fca5a5"}`}}>{r.mode==="income"?"수입":"지출"}</span>
              <span style={{...S.badge,background:t.bg,color:t.c,border:`1px solid ${t.b}`}}>{r.type}</span>
              <span style={{...S.badge,background:"#f1f5f9",color:"#64748b",border:"1px solid #e2e8f0"}}>{r.category}</span>
              {r.mode==="expense"&&r.target&&<span style={{...S.badge,background:"#fffbeb",color:"#d97706",border:"1px solid #fcd34d"}}>{r.target}</span>}
            </div>
            <div style={{fontSize:13,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",color:"#475569"}}>{r.excluded&&<span style={{background:"#fef3c7",color:"#92400e",borderRadius:6,padding:"1px 6px",marginRight:6,fontSize:10,fontWeight:700}}>합산제외</span>}{r.memo||"—"}</div>
            {r.foreignCurrency&&<div style={{fontSize:11,color:"#0369a1",marginTop:3}}>🌏 {r.foreignCurrency} {r.foreignAmount} · 수수료 {Number(r.feeAmount||0).toLocaleString()}원 {r.confirmed===false&&<span style={{background:"#fef3c7",color:"#92400e",borderRadius:6,padding:"1px 6px",marginLeft:4,fontSize:10,fontWeight:700}}>미확정</span>}</div>}
          </div>
          <div style={{textAlign:"right",minWidth:90}}>
            <div style={{fontSize:15,fontWeight:800,color:r.mode==="income"?"#16a34a":"#dc2626"}}>{r.mode==="income"?"+":"-"}{fmt(r.amount)}</div>
            <div style={{display:"flex",gap:4,justifyContent:"flex-end",marginTop:5}}>
              <button onClick={()=>startEdit(r)} style={S.editBtn}>수정</button>
              <button onClick={()=>toggleExclude(r)} style={S.exBtn}>{r.excluded?"제외해제":"제외"}</button>
              <button onClick={()=>{if(confirm("삭제할까요?")) handleDel(r.id);}} style={S.delBtn}>삭제</button>
            </div>
          </div>
        </div>);})}
      </div>
    </>}

    {/* 입력 */}
    {page==="input"&&<div>
      <div style={S.modeBar}>
        <button onClick={()=>{setIMode("expense");setEditRec(null);}} style={{...S.modeBtn,...(iMode==="expense"?{color:"#dc2626",borderBottom:"3px solid #ef4444",background:"#fff5f5"}:{})}}>💸 지출</button>
        <button onClick={()=>{setIMode("income"); setEditRec(null);}} style={{...S.modeBtn,...(iMode==="income" ?{color:"#16a34a",borderBottom:"3px solid #22c55e",background:"#f0fdf4"}:{})}}>💰 수입</button>
      </div>
      {iMode==="expense"&&<ExpPage expCats={expCats} onSave={handleSave} editData={editRec?.mode==="expense"?editRec:null} onCancel={()=>setEditRec(null)} showToast={showToast} cardPayDay={cardPayDay}/>}
      {iMode==="income" &&<IncPage incCats={incCats} onSave={handleSave} editData={editRec?.mode==="income" ?editRec:null} onCancel={()=>setEditRec(null)} showToast={showToast}/>}
    </div>}

    {/* 통계 */}
    {page==="stats"&&<StatsPage mRecs={mRecs} mExp={mExp} mInc={mInc} mET={mET} mIT={mIT} expCats={expCats} incCats={incCats} fMonth={fMonth} setFMonth={setFMonth} dlCSV={dlCSV} sorted={sortedIncl} csvMonth={csvMonth} csvAll={sorted}/>}

    <nav style={S.nav}>
      {[["home","🏠","홈"],["input","➕","입력"],["stats","📊","통계"]].map(([key,icon,label])=>(
        <button key={key} onClick={()=>{setPage(key);if(key!=="input")setEditRec(null);}}
          style={{...S.navBtn,...(page===key?{color:"#2563eb",borderTop:"2px solid #3b82f6"}:{})}}>
          <span style={{fontSize:key==="input"?26:20}}>{icon}</span>
          <span style={{fontSize:11,fontWeight:600}}>{label}</span>
        </button>
      ))}
    </nav>
    {/* 클립보드 자동 파싱 팝업 */}
    {clipPopup&&(
      <div style={{position:"fixed",bottom:90,left:16,right:16,maxWidth:448,margin:"0 auto",background:"#fff",borderRadius:16,boxShadow:"0 8px 32px #00000022",border:"1.5px solid #93c5fd",zIndex:40,padding:"16px"}}>
        <div style={{fontSize:13,color:"#2563eb",fontWeight:700,marginBottom:8}}>📋 카드 문자 감지됨 — 파싱할까요?</div>
        <div style={{fontSize:12,color:"#475569",marginBottom:12,lineHeight:1.6}}>
          {clipPopup.memo&&<span>사용처: <b>{clipPopup.memo}</b>　</span>}
          {clipPopup.amount&&<span>금액: <b style={{color:"#dc2626"}}>{Number(clipPopup.amount).toLocaleString("ko-KR")}원</b>　</span>}
          {clipPopup.date&&<span>날짜: <b>{clipPopup.date}</b></span>}
        </div>
        <div style={{display:"flex",gap:8}}>
          <button onClick={()=>{
            setClipPopup(null);
            setIMode("expense");
            setPage("input");
            // ExpPage에 파싱 데이터 전달용 sessionStorage 활용
            sessionStorage.setItem("clipParsed", JSON.stringify({
              mode:"expense", date:clipPopup.date||today(),
              type:"카드", category:expCats[0],
              target:"개인", amount:clipPopup.amount, memo:clipPopup.memo||""
            }));
          }} style={{flex:1,background:"#2563eb",color:"#fff",border:"none",borderRadius:10,padding:"10px",fontSize:14,fontWeight:700,cursor:"pointer"}}>
            ✅ 파싱하기
          </button>
          <button onClick={()=>setClipPopup(null)}
            style={{flex:1,background:"#f1f5f9",color:"#64748b",border:"none",borderRadius:10,padding:"10px",fontSize:14,fontWeight:600,cursor:"pointer"}}>
            무시
          </button>
        </div>
      </div>
    )}

    {toast&&<div style={S.toast}>{toast}</div>}
  </div>;
}

const S={
  root:    {minHeight:"100vh",background:"#f8fafc",color:"#1e293b",fontFamily:"'Noto Sans KR','Apple SD Gothic Neo',sans-serif",maxWidth:480,margin:"0 auto",paddingBottom:120},
  header:  {display:"flex",alignItems:"center",justifyContent:"space-between",padding:"16px 20px 12px",background:"#fff",borderBottom:"1px solid #f1f5f9",position:"sticky",top:0,zIndex:20,boxShadow:"0 1px 4px #0000000a"},
  logo:    {width:32,height:32,background:"linear-gradient(135deg,#3b82f6,#8b5cf6)",borderRadius:10,display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,fontWeight:900,color:"#fff"},
  filterBar:{display:"flex",gap:8,padding:"10px 14px",background:"#fff",borderBottom:"1px solid #f1f5f9"},
  mInput:  {flex:1,background:"#f8fafc",border:"1.5px solid #e2e8f0",color:"#1e293b",borderRadius:8,padding:"7px 8px",fontSize:13},
  sel:     {flex:1,background:"#f8fafc",border:"1.5px solid #e2e8f0",color:"#1e293b",borderRadius:8,padding:"7px 4px",fontSize:12},
  sumRow:  {display:"flex",gap:10,padding:"14px 14px 10px"},
  sumCard: {flex:1,background:"#fff",borderRadius:14,padding:"12px 10px",textAlign:"center",boxShadow:"0 1px 4px #0000000d"},
  listArea:{padding:"8px 14px",display:"flex",flexDirection:"column",gap:8},
  empty:   {textAlign:"center",color:"#94a3b8",padding:"48px 0",fontSize:14},
  card:    {display:"flex",alignItems:"center",gap:10,background:"#fff",borderRadius:14,padding:"12px 14px",boxShadow:"0 1px 4px #0000000d",border:"1px solid #f1f5f9"},
  cDate:   {textAlign:"center",minWidth:28,borderRight:"1px solid #f1f5f9",paddingRight:10},
  badge:   {fontSize:10,borderRadius:5,padding:"2px 7px",fontWeight:600,whiteSpace:"nowrap"},
  editBtn: {background:"#eff6ff",border:"none",color:"#2563eb",borderRadius:5,padding:"3px 8px",fontSize:11,cursor:"pointer",fontWeight:600},
  exBtn:   {background:"#fffbeb",border:"none",color:"#b45309",borderRadius:5,padding:"3px 8px",fontSize:11,cursor:"pointer",fontWeight:600},
  delBtn:  {background:"#fef2f2",border:"none",color:"#dc2626",borderRadius:5,padding:"3px 8px",fontSize:11,cursor:"pointer",fontWeight:600},
  modeBar: {display:"flex",borderBottom:"2px solid #f1f5f9",background:"#fff"},
  modeBtn: {flex:1,padding:"14px 8px",background:"none",border:"none",color:"#94a3b8",fontSize:15,cursor:"pointer",fontWeight:700,borderBottom:"3px solid transparent",marginBottom:-2},
  subBar:  {display:"flex",borderBottom:"1px solid #f1f5f9",padding:"0 16px",gap:4,background:"#fff"},
  subBtn:  {padding:"10px 14px",background:"none",border:"none",color:"#94a3b8",fontSize:13,cursor:"pointer",fontWeight:600,borderBottom:"2px solid transparent"},
  subOn:   {color:"#2563eb",borderBottom:"2px solid #3b82f6"},
  form:    {padding:"16px 20px",paddingBottom:"100px",display:"flex",flexDirection:"column",gap:14,background:"#f8fafc"},
  ft:      {fontSize:17,fontWeight:800,letterSpacing:-0.5,color:"#1e293b",marginBottom:2},
  inp:     {flex:1,background:"#fff",border:"1.5px solid #e2e8f0",borderRadius:9,color:"#1e293b",padding:"9px 12px",fontSize:14,outline:"none"},
  saveBtn: {background:"#2563eb",color:"#fff",border:"none",borderRadius:12,padding:"13px",fontSize:15,fontWeight:700,cursor:"pointer",width:"100%"},
  cancelBtn:{background:"#f1f5f9",color:"#64748b",border:"none",borderRadius:12,padding:"11px",fontSize:14,cursor:"pointer",width:"100%"},
  exBox:   {background:"#f0f9ff",borderRadius:8,padding:"10px 14px",border:"1px dashed #93c5fd"},
  exL:     {fontSize:11,color:"#3b82f6",marginBottom:4,fontWeight:600},
  exP:     {fontSize:12,color:"#64748b",margin:0,lineHeight:1.7},
  ta:      {background:"#fff",border:"1.5px solid #e2e8f0",borderRadius:10,color:"#1e293b",padding:"12px",fontSize:13,minHeight:100,resize:"vertical",outline:"none",lineHeight:1.6},
  preview: {background:"#fff",borderRadius:12,padding:16,display:"flex",flexDirection:"column",gap:12,border:"1.5px solid #93c5fd"},
  nav:     {position:"fixed",bottom:0,left:"50%",transform:"translateX(-50%)",width:"100%",maxWidth:480,display:"flex",background:"#fff",borderTop:"1px solid #f1f5f9",zIndex:30,boxShadow:"0 -1px 8px #0000000d"},
  navBtn:  {flex:1,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:2,padding:"10px 0 12px",background:"none",border:"none",borderTop:"2px solid transparent",color:"#94a3b8",cursor:"pointer"},
  toast:   {position:"fixed",bottom:84,left:"50%",transform:"translateX(-50%)",background:"#1e293b",color:"#fff",padding:"11px 22px",borderRadius:22,fontSize:14,boxShadow:"0 4px 20px #00000033",zIndex:999,whiteSpace:"nowrap",fontWeight:600},
};

const Sc={
  cbEdit:  {background:"#eff6ff",border:"none",color:"#2563eb",borderRadius:5,padding:"4px 9px",fontSize:11,cursor:"pointer",fontWeight:600},
  cbDel:   {background:"#fef2f2",border:"none",color:"#dc2626",borderRadius:5,padding:"4px 9px",fontSize:11,cursor:"pointer",fontWeight:600},
  cbSave:  {background:"#2563eb",border:"none",color:"#fff",borderRadius:5,padding:"4px 9px",fontSize:11,cursor:"pointer",fontWeight:600},
  cbCancel:{background:"#f1f5f9",border:"none",color:"#64748b",borderRadius:5,padding:"4px 9px",fontSize:11,cursor:"pointer",fontWeight:600},
};
