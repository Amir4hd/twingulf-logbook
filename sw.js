/* Keeps the app files on the tablet so it opens without internet. Data is kept by Firestore itself. */
const V='V2.32';
const SHELL=['./','index.html','platform.js','firebase-config.js','manifest.webmanifest','icon.svg','icon-192.png','icon-512.png','icon-badge-96.png','vendor/firebase-app-compat.js','vendor/firebase-auth-compat.js','vendor/firebase-firestore-compat.js','vendor/firebase-storage-compat.js','vendor/pdf.min.js','vendor/pdf.worker.min.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(SHELL)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  const r=e.request;if(r.method!=='GET')return;
  const u=new URL(r.url);
  if(u.origin===location.origin){
    // app files: try the network first (so updates arrive), fall back to the stored copy
    e.respondWith(fetch(r).then(res=>{const c=res.clone();caches.open(V).then(x=>x.put(r,c));return res;}).catch(()=>caches.match(r,{ignoreSearch:true}).then(m=>m||caches.match('index.html'))));
  }else if(/fonts\.(googleapis|gstatic)\.com$/.test(u.host)){
    e.respondWith(caches.match(r).then(m=>m||fetch(r).then(res=>{const c=res.clone();caches.open(V).then(x=>x.put(r,c));return res;})));
  }
});

/* Real phone push notifications (e.g. Press -> Packaging messages), sent by functions/api/push-send.js. */
self.addEventListener('push',e=>{
  let data={title:'Twin Gulf Plant Logbook',body:'New message'};
  try{if(e.data){const j=e.data.json();if(j&&typeof j==='object')Object.assign(data,j);}}catch(e2){}
  e.waitUntil(self.registration.showNotification(data.title,{body:data.body,icon:'icon-192.png',badge:'icon-badge-96.png',color:'#154a3c',tag:'plant-logbook',renotify:true,data:{url:data.url||'./'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||'./';
  e.waitUntil(self.clients.matchAll({type:'window'}).then(list=>{
    for(const c of list){if('focus' in c)return c.focus();}
    if(self.clients.openWindow)return self.clients.openWindow(url);
  }));
});
