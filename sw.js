// 雲蔵：アプリの画面を覚えておく仕組み（写真や動画は覚えない）
const CACHE = 'jisaku-cloud-v14';
const FILES = ['./', './index.html', './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('jisaku-cloud-') && k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.url.startsWith(mediaRoot)) {
    const session = sessions.get(req.url.slice(mediaRoot.length));
    event.respondWith(session ? serveVideo(session, req) : new Response(null,{status:410}));
    return;
  }
  // 門番（別の場所）への通信は、ここでは何もしない
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await Promise.race([
          fetch(req),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
        ]);
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put('./index.html', copy));
        }
        return res;
      } catch (e) {
        return (await caches.open(CACHE).then(c => c.match('./index.html'))) || Response.error();
      }
    })());
    return;
  }
  event.respondWith(caches.open(CACHE).then(c => c.match(req)).then(hit => hit || fetch(req)));
});

// 動画はディスクキャッシュに入れない。推測できない一時URLだけをプレイヤーに渡す。
const mediaRoot = new URL('./__video__/', self.location.href).href;
const sessions = new Map();
const BLOCK = 1024 * 1024;
function release(s) {
  s.controller.abort();
  s.parts.clear();
  s.port.close();
  sessions.delete(s.key);
  clearTimeout(s.timer);
}
function touch(s) {
  clearTimeout(s.timer);
  s.timer = setTimeout(() => release(s), 180000);
}
self.addEventListener('message', event => {
  const d = event.data, port = event.ports[0];
  if (!d || d.type !== 'kumogura-video-13' || !port) return;
  if (!Number.isSafeInteger(d.size) || d.size < 1 || !/^[a-f0-9]{32}$/.test(d.key)) return;
  const u = new URL(d.src);
  if (u.protocol !== 'https:' || !/^\/raw\/[\w-]+$/.test(u.pathname) || u.origin === self.location.origin) return;
  for (const other of sessions.values()) if (other.owner === event.source.id) release(other);
  const s = {key:d.key, owner:event.source.id, port, size:d.size, url:u.href,
    mime:/^video\/[\w.+-]+$/.test(d.mime) ? d.mime : 'video/mp4',
    parts:new Map(), controller:new AbortController()};
  sessions.set(s.key,s);
  touch(s);
  port.onmessage = e => {
    if (e.data === 'close') return release(s);
    if (e.data === 'play' || e.data === 'pause') s.playing = e.data === 'play';
    touch(s);
  };
  port.postMessage({url:mediaRoot+s.key});
  event.waitUntil(warm(s));
});
async function warm(s) {
  const target = Math.min(s.size, BLOCK);
  try {
    for (let i=0;i*BLOCK<target;i++) {
      await block(s,i);
      if (s.controller.signal.aborted) return;
      s.port.postMessage({percent:Math.round(100*Math.min(target,(i+1)*BLOCK)/target)});
    }
  } catch { if (!s.controller.signal.aborted) s.port.postMessage({failed:true}); }
}
function block(s,i) {
  if (s.parts.has(i)) {
    const hit=s.parts.get(i);
    s.parts.delete(i); s.parts.set(i,hit);
    return hit;
  }
  const start=i*BLOCK, end=Math.min(start+BLOCK,s.size)-1;
  const job=(async()=>{
    for(let attempt=0;attempt<2;attempt++) {
      const ctl = new AbortController(), stop=()=>ctl.abort();
      if (s.controller.signal.aborted) throw Error('closed');
      s.controller.signal.addEventListener('abort',stop,{once:true});
      const timeout=setTimeout(stop,18000);
      try {
        const r=await fetch(s.url,{headers:{Range:'bytes='+start+'-'+end},cache:'no-store',
          credentials:'omit',redirect:'error',signal:ctl.signal});
        if (r.status!==206 || r.headers.get('content-range')!=='bytes '+start+'-'+end+'/'+s.size) {
          if(r.body) await r.body.cancel();
          throw Error('range');
        }
        const data=new Uint8Array(await r.arrayBuffer());
        if(data.length!==end-start+1) throw Error('length');
        return data;
      } catch(e) { if(attempt || e.message==='range') throw e; }
      finally {clearTimeout(timeout); s.controller.signal.removeEventListener('abort',stop);}
    }
  })();
  s.parts.set(i,job);
  // Keep the header and last block for repeated metadata requests.
  while(s.parts.size>32) {
    const oldest = Array.from(s.parts.keys()).find(n=>n!==0 && n!==Math.floor((s.size-1)/BLOCK));
    s.parts.delete(oldest);
  }
  job.catch(()=>{if(s.parts.get(i)===job)s.parts.delete(i);});
  return job;
}
function serveVideo(s,req) {
  touch(s);
  const range=req.headers.get('range');
  let pos=0, end=s.size-1;
  if (range) {
    const m=/^bytes=(\d*)-(\d*)$/i.exec(range);
    if(m && m[1]) {pos=Number(m[1]); if(m[2])end=Math.min(end,Number(m[2]));}
    else if(m && m[2]) pos=Math.max(0,s.size-Number(m[2]));
    else pos=s.size;
    if(pos>end) return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+s.size}});
  }
  const headers={'Content-Type':s.mime,'Accept-Ranges':'bytes','Content-Length':String(end-pos+1),
    'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  if(range)headers['Content-Range']='bytes '+pos+'-'+end+'/'+s.size;
  let cancelled=false;
  const body=req.method==='HEAD'?null:new ReadableStream({
    async pull(controller) {
      if(cancelled || req.signal.aborted) { controller.close(); return; }
      const i=Math.floor(pos/BLOCK);
      try {
        const current=block(s,i);
        // Start the next two ranges while the requested range is in flight.
        if (s.playing && !cancelled) {
          for (let n=i+1;n<=i+2 && n*BLOCK<=end;n++) block(s,n).catch(()=>{});
        }
        const data=await current;
        if(cancelled)return;
        touch(s);
        const next=Math.min(end+1,(i+1)*BLOCK);
        controller.enqueue(data.slice(pos-i*BLOCK,next-i*BLOCK));
        pos=next;
        if(pos>end) controller.close();

      } catch(e) {if(!cancelled)controller.error(e);}
    },
    cancel() {cancelled=true;}
  }, {highWaterMark:0});
  return new Response(body,{status:range?206:200,headers});
}
