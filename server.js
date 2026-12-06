const express = require('express');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const PORT = Number(process.env.PORT || 3050);
const NIGHTSCOUT_URL = (process.env.NIGHTSCOUT_URL || '').replace(/\/$/, '');
const API_SECRET = process.env.API_SECRET || '';
const NS_TIMEOUT = Math.max(3000, Number(process.env.NS_TIMEOUT || 20000));

app.use(express.json({ limit: '1mb' }));
app.use('/dane', express.static(require('path').join(__dirname, 'public')));
app.get('/dane', (req, res) => res.sendFile(require('path').join(__dirname, 'public', 'index.html')));

function nsHeaders() {
  if (!API_SECRET) return {};
  return { 'api-secret': crypto.createHash('sha1').update(API_SECRET).digest('hex') };
}
async function nsGet(endpoint, params = {}) {
  if (!NIGHTSCOUT_URL) throw new Error('Brak NIGHTSCOUT_URL w .env');
  const response = await axios.get(NIGHTSCOUT_URL + endpoint, {
    headers: nsHeaders(), params, timeout: NS_TIMEOUT
  });
  return response.data;
}
async function nsPost(endpoint, body) {
  if (!NIGHTSCOUT_URL) throw new Error('Brak NIGHTSCOUT_URL w .env');
  const response = await axios.post(NIGHTSCOUT_URL + endpoint, body, {
    headers: { ...nsHeaders(), 'Content-Type': 'application/json' },
    timeout: NS_TIMEOUT
  });
  return response.data;
}
function num(v) {
  const n = Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}
function entryTime(e) {
  const n = Number(e.date);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(e.dateString || e.sysTime || e.created_at || '');
  return Number.isFinite(parsed) ? parsed : 0;
}
function treatmentTime(t) {
  const n = Number(t.timestamp);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(t.created_at || t.date || '');
  return Number.isFinite(parsed) ? parsed : 0;
}
function normalizeEntry(e) {
  const date = entryTime(e);
  return { ...e, date, sgv: num(e.sgv), direction: e.direction || 'NOT COMPUTABLE' };
}
function normalizeTreatment(t) {
  return {
    ...t,
    timestamp: treatmentTime(t),
    insulin: num(t.insulin ?? t.insulinUnits),
    carbs: num(t.carbs ?? t.carbs_g)
  };
}
function rangeStats(entries) {
  const values = entries.map(e => e.sgv).filter(v => Number.isFinite(v) && v > 0);
  if (!values.length) return { count: 0, average: null, median: null, min: null, max: null, tir: 0, low: 0, high: 0, veryLow: 0, veryHigh: 0 };
  const sorted = [...values].sort((a,b) => a-b);
  const pct = n => Math.round(n / values.length * 1000) / 10;
  return {
    count: values.length,
    average: Math.round(values.reduce((a,b)=>a+b,0)/values.length),
    median: Math.round((sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.ceil((sorted.length-1)/2)]) / 2),
    min: sorted[0], max: sorted[sorted.length-1],
    tir: pct(values.filter(v=>v>=70&&v<=180).length),
    low: pct(values.filter(v=>v<70).length),
    high: pct(values.filter(v=>v>180).length),
    veryLow: pct(values.filter(v=>v<54).length),
    veryHigh: pct(values.filter(v=>v>250).length)
  };
}
function summarize(entries, treatments, hours) {
  const stats = rangeStats(entries);
  const insulin = treatments.reduce((s,t)=>s+t.insulin,0);
  const carbs = treatments.reduce((s,t)=>s+t.carbs,0);
  const days = hours / 24;
  return {
    ...stats, hours, days,
    insulin: Math.round(insulin*100)/100,
    carbs: Math.round(carbs*10)/10,
    treatmentCount: treatments.length,
    first: entries[0] || null,
    latest: entries[entries.length-1] || null
  };
}

app.get('/health', async (req, res) => {
  const result = { ok: true, service: 'xdrip-cgm', nightscoutConfigured: Boolean(NIGHTSCOUT_URL) };
  try {
    if (NIGHTSCOUT_URL) {
      const status = await nsGet('/api/v1/status.json');
      result.nightscout = true;
      result.nightscoutStatus = status?.status || 'reachable';
    } else result.nightscout = false;
    res.json(result);
  } catch (e) {
    res.status(502).json({ ...result, ok: false, nightscout: false, error: e.message });
  }
});

// Jedno źródło prawdy: entries i treatments pobierane z Nightscout.
app.get('/dane/api/data', async (req, res) => {
  try {
    const hours = Math.min(2160, Math.max(1, Number.parseInt(req.query.hours, 10) || 72));
    const count = Math.min(26000, Math.ceil(hours * 12) + 60);
    const [entriesRaw, treatmentsRaw] = await Promise.all([
      nsGet('/api/v1/entries/sgv.json', { count }),
      nsGet('/api/v1/treatments.json', { count: 10000 })
    ]);
    const cutoff = Date.now() - hours * 3600000;
    const entries = (Array.isArray(entriesRaw) ? entriesRaw : [])
      .map(normalizeEntry).filter(e=>e.date>=cutoff&&e.sgv>0)
      .sort((a,b)=>a.date-b.date);
    const treatments = (Array.isArray(treatmentsRaw) ? treatmentsRaw : [])
      .map(normalizeTreatment)
      .filter(t=>t.timestamp>=cutoff)
      .sort((a,b)=>a.timestamp-b.timestamp);
    res.json({
      source: 'nightscout',
      entries, treatments,
      latest: entries[entries.length-1] || {},
      stats: summarize(entries, treatments, hours)
    });
  } catch (err) {
    console.error('Nightscout data error:', err.message);
    res.status(502).json({ error: 'Nie można pobrać danych z Nightscout', details: err.response?.data || err.message });
  }
});

// Historia: endpoint paginowany po dniach, nadal czyta wyłącznie Nightscout.
app.get('/dane/api/history', async (req, res) => {
  try {
    const days = Math.min(90, Math.max(1, Number.parseInt(req.query.days,10)||7));
    const hours = days*24;
    const count = Math.min(26000, Math.ceil(hours*12)+60);
    const [entriesRaw, treatmentsRaw] = await Promise.all([
      nsGet('/api/v1/entries/sgv.json',{count}),
      nsGet('/api/v1/treatments.json',{count:10000})
    ]);
    const cutoff=Date.now()-hours*3600000;
    const entries=(Array.isArray(entriesRaw)?entriesRaw:[]).map(normalizeEntry).filter(e=>e.date>=cutoff&&e.sgv>0).sort((a,b)=>a.date-b.date);
    const treatments=(Array.isArray(treatmentsRaw)?treatmentsRaw:[]).map(normalizeTreatment).filter(t=>t.timestamp>=cutoff).sort((a,b)=>a.timestamp-b.timestamp);
    const byDay={};
    for (const e of entries) {
      const day=new Date(e.date).toISOString().slice(0,10);
      (byDay[day] ||= {date:day, entries:[], treatments:[]}).entries.push(e);
    }
    for (const t of treatments) {
      const day=new Date(t.timestamp).toISOString().slice(0,10);
      (byDay[day] ||= {date:day, entries:[], treatments:[]}).treatments.push(t);
    }
    const daysOut=Object.values(byDay).sort((a,b)=>a.date.localeCompare(b.date)).map(d=>({
      date:d.date, stats:rangeStats(d.entries), insulin:Math.round(d.treatments.reduce((s,t)=>s+t.insulin,0)*100)/100,
      carbs:Math.round(d.treatments.reduce((s,t)=>s+t.carbs,0)*10)/10, treatmentCount:d.treatments.length
    }));
    res.json({source:'nightscout',days:daysOut,entries,treatments});
  } catch(err) {
    res.status(502).json({error:'Nie można pobrać historii z Nightscout',details:err.response?.data||err.message});
  }
});

// Dodatkowe statystyki okien: 7, 14, 30, 90 dni.
app.get('/dane/api/stats', async (req,res)=>{
  try {
    const days=Math.min(90,Math.max(1,Number.parseInt(req.query.days,10)||14));
    const hours=days*24, count=Math.min(26000,Math.ceil(hours*12)+60);
    const [er,tr]=await Promise.all([
      nsGet('/api/v1/entries/sgv.json',{count}),
      nsGet('/api/v1/treatments.json',{count:10000})
    ]);
    const cutoff=Date.now()-hours*3600000;
    const entries=(Array.isArray(er)?er:[]).map(normalizeEntry).filter(e=>e.date>=cutoff&&e.sgv>0);
    const treatments=(Array.isArray(tr)?tr:[]).map(normalizeTreatment).filter(t=>t.timestamp>=cutoff);
    res.json({source:'nightscout',...summarize(entries,treatments,hours)});
  } catch(err) {
    res.status(502).json({error:'Nie można obliczyć statystyk Nightscout',details:err.response?.data||err.message});
  }
});

// Ręczne terapie zapisujemy bezpośrednio do Nightscout.
app.post('/dane/api/treatments', async (req,res)=>{
  try {
    const insulin=num(req.body.insulin), carbs=num(req.body.carbs);
    if(insulin<=0&&carbs<=0) return res.status(400).json({error:'Podaj insulinę lub węglowodany.'});
    const timestamp=Number(req.body.timestamp)||Date.now();
    const doc={
      eventType:'Meal Bolus',
      created_at:new Date(timestamp).toISOString(),
      eventTime:new Date(timestamp).toISOString(),
      insulin:insulin||undefined, carbs:carbs||undefined,
      enteredBy:'xdrip-cgm',
      notes:String(req.body.notes||'').slice(0,500)
    };
    const saved=await nsPost('/api/v1/treatments',doc);
    res.json({success:true,source:'nightscout',doc:saved});
  } catch(err) {
    res.status(502).json({error:'Nie udało się zapisać wpisu w Nightscout',details:err.response?.data||err.message});
  }
});

// Usuwanie przez tę aplikację wyłączone: wpisy są zarządzane w bazie Nightscout.
app.delete('/dane/api/treatments/:ts',(req,res)=>{
  res.status(405).json({error:'Usuwanie wpisów z poziomu CGM jest wyłączone. Zarządzaj wpisem w Nightscout.'});
});

app.get('/dane/api/treemap',async(req,res)=>{
  try{
    const raw=await nsGet('/api/v1/treatments.json',{count:10000});
    const cutoff=Date.now()-90*86400000;
    const treatments=(Array.isArray(raw)?raw:[]).map(normalizeTreatment).filter(t=>t.timestamp>=cutoff&&t.insulin>0);
    res.json({source:'nightscout',treatments});
  }catch(err){
    res.status(502).json({error:'Nie można pobrać danych terapii z Nightscout',details:err.response?.data||err.message});
  }
});

app.listen(PORT,'127.0.0.1',()=>console.log('xDrip CGM działa: http://127.0.0.1:'+PORT+'/dane'));
