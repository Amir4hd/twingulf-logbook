/* Connects the logbook to Firebase. It gives the app the same small interface it used inside Claude:
   claude.use('db'|'user'|'downloads'). Sign-in screen, offline storage and admin check live here. */
(function(){
  const cfg=window.FIREBASE_CONFIG||{};
  const q=new URLSearchParams(location.search);
  function el(h){const d=document.createElement('div');d.innerHTML=h;return d.firstElementChild;}
  const css=document.createElement('style');
  css.textContent='#lg{position:fixed;inset:0;z-index:99999;background:#e9ece7;display:flex;align-items:center;justify-content:center;padding:16px;font:16px system-ui,sans-serif;color:#17211c}#lg form{background:#fff;border:1px solid #cdd5ca;border-radius:12px;padding:24px;width:min(380px,100%);display:flex;flex-direction:column;gap:12px}#lg h1{margin:0;font-size:22px}#lg label{display:flex;flex-direction:column;gap:4px;font-size:14px;color:#56645b}#lg input{font-size:18px;padding:12px;border:1px solid #9aa89d;border-radius:8px}#lg button{font-size:18px;padding:14px;border:0;border-radius:8px;background:#1f5a3a;color:#fff}#lg .e{color:#a31d1d;font-size:14px;min-height:18px}';
  document.head.appendChild(css);
  function fail(msg){document.body.appendChild(el('<div id="lg"><form><h1>Setup needed</h1><p>'+msg+'</p></form></div>'));}
  if(!cfg.apiKey||/PASTE/.test(cfg.apiKey)||!window.firebase){window.claude={use:async()=>null};document.addEventListener('DOMContentLoaded',()=>fail('Open firebase-config.js and paste the Firebase settings (see SETUP.md).'));return;}
  /* One browser keeps a single signed-in account for all its tabs. To let tab 1 be Press, tab 2 Laboratory and tab 3 Packaging,
     a tab that finds another normal tab already open signs in on its own (separate login, no offline storage). */
  const mySid=(()=>{let v=null;try{v=sessionStorage.getItem('plant.sid');}catch(e){}if(!v){v='s'+Math.random().toString(36).slice(2,10)+Date.now().toString(36);try{sessionStorage.setItem('plant.sid',v);}catch(e){}}return v;})();
  let extra=false;
  try{const m=JSON.parse(localStorage.getItem('plant.tabs')||'{}')||{},now=Date.now();extra=Object.keys(m).some(k=>k!==mySid&&m[k]&&!m[k].x&&now-m[k].t<150000);}catch(e){}
  window.__plantExtra=extra;
  try{const m=JSON.parse(localStorage.getItem('plant.tabs')||'{}')||{};m[mySid]={t:Date.now(),x:extra};localStorage.setItem('plant.tabs',JSON.stringify(m));}catch(e){}
  const fbApp=extra?firebase.initializeApp(cfg,'tab_'+mySid):firebase.initializeApp(cfg);
  const auth=fbApp.auth(),fs=fbApp.firestore();
  if(!extra){
    try{fs.settings({cacheSizeBytes:firebase.firestore.CACHE_SIZE_UNLIMITED});}catch(e){}
    fs.enablePersistence({synchronizeTabs:true}).catch(()=>{});
  }
  const writeErr=e=>{try{window.dispatchEvent(new CustomEvent('plant-write-error',{detail:e}));}catch(_){}};
  // Offline writes are stored on the device and sent later; do not make the screen wait for the server.
  const w=p=>{const slow=new Promise(r=>setTimeout(r,1200));p.catch(writeErr);return Promise.race([p,slow]);};
  // Firestore refuses 'undefined' values (the Claude version silently dropped them), so remove them before saving.
  const clean=v=>{if(v===undefined)return undefined;if(v==='$$SERVER_TIME$$')return firebase.firestore.FieldValue.serverTimestamp();if(v===null||typeof v!=='object')return v;if(Array.isArray(v)){if(v.some(Array.isArray))return {'$nested':JSON.stringify(v)};return v.map(x=>{const c=clean(x);return c===undefined?null:c;});}if(typeof v.toDate==='function'||v instanceof Date)return v;const o={};for(const k in v){const c=clean(v[k]);if(c!==undefined)o[k]=c;}return o;};
  // Firestore cannot store lists inside lists, so those are saved as text and turned back into lists when read.
  const unpack=v=>{if(v===null||typeof v!=='object')return v;if(Array.isArray(v))return v.map(unpack);if(typeof v.$nested==='string'&&Object.keys(v).length===1){try{return JSON.parse(v.$nested);}catch(e){return v;}}if(typeof v.toDate==='function'){try{return v.toDate().toISOString();}catch(e){return null;}}if(v instanceof Date)return v.toISOString();const o={};for(const k in v)o[k]=unpack(v[k]);return o;};
  const wrapSnap=s=>{if(!s)return s;if(s.docs){const docs=s.docs.map(wrapSnap);return {docs:docs,size:s.size,empty:s.empty,forEach:f=>docs.forEach(f)};}return {id:s.id,exists:s.exists,ref:s.ref,data:()=>unpack(s.data())};};
  const wrapDoc=r=>({id:r.id,path:r.path,
    get:async()=>wrapSnap(await r.get()),
    set:d=>w(r.set(clean(d))),
    update:d=>w(r.set(clean(d),{merge:true})),
    delete:()=>w(r.delete()),
    onSnapshot:(n,e)=>r.onSnapshot({includeMetadataChanges:false},x=>n(wrapSnap(x)),e||(()=>{}))});
  const wrapQ=c=>({
    where:(f,o,v)=>wrapQ(c.where(f,o,v)),orderBy:(f,d)=>wrapQ(c.orderBy(f,d)),limit:n=>wrapQ(c.limit(n)),
    get:async(o)=>wrapSnap(await (o?c.get(o):c.get())),onSnapshot:(n,e)=>c.onSnapshot(x=>n(wrapSnap(x)),e||(()=>{})),
    doc:id=>wrapDoc(id?c.doc(id):c.doc()),
    add:async d=>{const r=c.doc();w(r.set(clean(d)));return wrapDoc(r);}});
  // Atomic multi-document writes (e.g. moving a log entry from one day's document to another).
  // Paths in, not wrapped doc objects, to keep this usable the same way from app code as db.doc()/db.collection().
  const wrapBatch=()=>{const b=fs.batch();return {
    set:(path,d,opts)=>{b.set(fs.doc(path),clean(d),opts||{merge:true});},
    update:(path,d)=>{b.set(fs.doc(path),clean(d),{merge:true});},
    delete:path=>{b.delete(fs.doc(path));},
    commit:()=>w(b.commit())};};
  const db={doc:p=>wrapDoc(fs.doc(p)),collection:p=>wrapQ(fs.collection(p)),batch:wrapBatch,serverTime:'$$SERVER_TIME$$'};
  let ready=null;
  function signedIn(){
    if(ready)return ready;
    ready=new Promise(res=>{
      if(q.has('signout'))auth.signOut().then(()=>history.replaceState(null,'',location.pathname));
      auth.onAuthStateChanged(u=>{
        const old=document.getElementById('lg');if(old)old.remove();
        if(u){res(u);return;}
        const f=el('<div id="lg"><form><h1>Twin Gulf Plant Logbook</h1><label>User name<input id="lgE" type="text" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" required></label><label>Password<input id="lgP" type="password" autocomplete="current-password" required></label><div class="e" id="lgX"></div><button type="submit">Sign in</button></form></div>');
        document.body.appendChild(f);
        f.querySelector('form').onsubmit=async ev=>{ev.preventDefault();
          try{let un=f.querySelector('#lgE').value.trim().toLowerCase();if(un.indexOf('@')<0)un+='@local.com';await auth.signInWithEmailAndPassword(un,f.querySelector('#lgP').value);}
          catch(e){f.querySelector('#lgX').textContent=(navigator.onLine?'Wrong user name or password.':'No internet. You must be online for the first sign-in.');}};
      });
    });
    return ready;
  }

  // Sign-out button (bottom-left, small). Asks first; needs internet because signing in again needs it.
  function addSignOut(u){
    if(document.getElementById('lgOut')||!u)return;
    const st=document.createElement('style');
    st.textContent='#lgOut{position:fixed;left:8px;bottom:8px;z-index:9000;font:13px system-ui,sans-serif;padding:8px 12px;border-radius:8px;border:1px solid #9aa89d;background:rgba(251,252,250,.92);color:#17211c;opacity:.75}#lgOut:hover,#lgOut:focus{opacity:1}@media (prefers-color-scheme:dark){#lgOut{background:rgba(23,33,28,.92);color:#e9ece7;border-color:#56645b}}';
    document.head.appendChild(st);
    const b=document.createElement('button');b.id='lgOut';b.type='button';b.textContent='Sign out';b.title=(u.email||'').replace(/@local\.com$/,'');
    b.onclick=async()=>{
      if(!navigator.onLine){alert('No internet. Signing out is blocked, because signing in again needs internet and unsent entries must be uploaded first.');return;}
      if(!confirm('Sign out '+((u.email||'').replace(/@local\.com$/,'')||'this account')+'?\n\nThis tablet will need the user name and password and internet to sign in again.'))return;
      try{await auth.signOut();}catch(e){}
      try{localStorage.removeItem('plant.view');}catch(e){}
      location.href=location.pathname;};
    document.body.appendChild(b);
  }
  const user={
    canEdit:async()=>{const u=await signedIn();try{const s=await fs.doc('admins/'+u.uid).get();return s.exists;}catch(e){return false;}},
    info:async()=>{const u=await signedIn();return {uid:u.uid,email:u.email||''};},
    signOut:async()=>{
      if(!navigator.onLine){alert('No internet. Signing out is blocked, because signing in again needs internet.');return;}
      try{await auth.signOut();}catch(e){}
      try{localStorage.removeItem('plant.view');localStorage.removeItem('plant.appr');}catch(e){}
      location.href=location.pathname;},
    setAccountPassword:async(email,password)=>{
      const u=await signedIn();const tok=await u.getIdToken();
      let r;try{r=await fetch('/api/set-password',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+tok},body:JSON.stringify({email,password})});}catch(e){throw new Error('No connection to the server.');}
      let j={};try{j=await r.json();}catch(e){}
      if(!r.ok)throw new Error(j.error||('The server refused (code '+r.status+'). The one-time server setup may be missing.'));
      return true;},
    changeMyPassword:async(oldPassword,newPassword)=>{
      const u=await signedIn();const tok=await u.getIdToken();
      let r;try{r=await fetch('/api/change-my-password',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+tok},body:JSON.stringify({oldPassword,newPassword})});}catch(e){throw new Error('No connection to the server.');}
      let j={};try{j=await r.json();}catch(e){}
      if(!r.ok)throw new Error(j.error||('The server refused (code '+r.status+').'));
      return j;},
    backupExport:async()=>{
      /* The server now hands out the backup in small pieces (a collection list, then one page per
         collection) instead of building the whole thing in one request, since one giant request started
         tripping Cloudflare's per-invocation CPU limit once the database grew past a few thousand
         documents. This assembles the pieces back into the exact same {project,takenAt,counts,
         totalDocuments,collections} shape the rest of the app (the download button, restore) already
         expects, so nothing else needed to change. */
      const u=await signedIn();const tok=await u.getIdToken();
      const sleep=ms=>new Promise(res=>setTimeout(res,ms));
      const call=async(qs)=>{
        /* A lone page can hit a transient hiccup under this many back-to-back requests (15+ collections,
           some spanning several pages). Retry with a growing pause before giving up on it. */
        let lastErr=null;
        for(let attempt=0;attempt<4;attempt++){
          if(attempt>0)await sleep([0,1000,3000,8000][attempt]);
          let r;try{r=await fetch('/api/backup-export'+(qs||''),{headers:{Authorization:'Bearer '+tok}});}catch(e){lastErr=new Error('No connection to the server.');continue;}
          let j={};try{j=await r.json();}catch(e){}
          if(!r.ok){lastErr=new Error(j.error||('The server refused (code '+r.status+').'));continue;}
          return j;
        }
        throw lastErr;};
      const list=await call('');
      const ids=Array.isArray(list.collections)?list.collections:[];
      const collections={};
      for(const id of ids){
        const docs=[];let pageToken;
        do{
          const qs='?collection='+encodeURIComponent(id)+(pageToken?'&pageToken='+encodeURIComponent(pageToken):'');
          const page=await call(qs);
          (page.documents||[]).forEach(d=>docs.push(d));
          pageToken=page.nextPageToken||null;
          await sleep(250); /* small pause between pages so this doesn't look like a burst to the edge */
        }while(pageToken);
        collections[id]=docs;
      }
      const counts={};let totalDocuments=0;
      for(const id of Object.keys(collections)){counts[id]=collections[id].length;totalDocuments+=collections[id].length;}
      return {project:list.project,takenAt:list.takenAt,counts,totalDocuments,collections};},
    backupRestore:async(payload)=>{
      const u=await signedIn();const tok=await u.getIdToken();
      let r;try{r=await fetch('/api/backup-restore',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+tok},body:JSON.stringify(payload)});}catch(e){throw new Error('No connection to the server.');}
      let j={};try{j=await r.json();}catch(e){}
      if(!r.ok)throw new Error(j.error||('The server refused (code '+r.status+').'));
      return j;},
    /* Re-enters the CURRENT admin's own password against Firebase Auth itself, without signing out or
       switching accounts -- a wrong password simply rejects, the existing session is untouched either way.
       Used by the Production Restore wizard's step 3 identity check, separate from (and in addition to)
       the Master Recovery Password, which the server checks on its own. */
    reauthPassword:async(password)=>{
      const u=await signedIn();
      if(!u.email)throw new Error('This account has no password to re-check.');
      const cred=firebase.auth.EmailAuthProvider.credential(u.email,password);
      try{await u.reauthenticateWithCredential(cred);}catch(e){throw new Error('Wrong admin password.');}
      return true;},
    /* Thin, generic wrapper around /api/restore -- the Production Restore wizard's one endpoint, actions
       dispatched by payload.action (see the comment at the top of functions/api/restore.js).
       Retries a small, specific set of TRANSIENT failures with backoff instead of throwing immediately:
       a 503 with a non-JSON body (Cloudflare's own "Worker exceeded resource limits" error page, seen
       live during testing on rare occasions even after CPU-usage fixes -- no amount of code tuning fully
       eliminates it, since Cloudflare's CPU-time enforcement has some inherent jitter) and a 409 whose
       message says a previous step is "still finishing" (this server's own lock, see acquireLock in
       restore.js). Both are safe to retry as-is: every tick-style action is protected by a fencing token
       that discards stale results rather than double-applying them, so retrying just waits out the lock
       or the crashed invocation and tries again. Every other failure (wrong password, permission denied,
       bad request, server misconfiguration) is NOT in this set and still throws immediately, same as
       before -- those are not transient and retrying would just repeat them. Without this, a single rare
       transient blip could abort an in-progress production restore or rollback partway through, leaving
       maintenance mode stuck on and the job needing manual help to resume. */
    restoreCall:async(payload)=>{
      const u=await signedIn();const tok=await u.getIdToken();
      const delays=[2000,4000,8000,15000,25000,40000];
      for(let attempt=0;;attempt++){
        let r;try{r=await fetch('/api/restore',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+tok},body:JSON.stringify(payload)});}catch(e){throw new Error('No connection to the server.');}
        let j={},parseError=false;try{j=await r.json();}catch(e){parseError=true;}
        if(r.ok)return j;
        const transient=(r.status===503&&parseError)||(r.status===409&&/still finishing/i.test(j.error||''));
        if(transient&&attempt<delays.length){await new Promise(res=>setTimeout(res,delays[attempt]));continue;}
        throw new Error(j.error||('The server refused (code '+r.status+').'));
      }},
    can:async()=>true,isOwner:async()=>false};
  const downloads={save:async x=>{const b=new Blob([x.data],{type:'text/csv;charset=utf-8'});const a=document.createElement('a');a.href=URL.createObjectURL(b);a.download=x.filename;document.body.appendChild(a);a.click();setTimeout(()=>{URL.revokeObjectURL(a.href);a.remove();},1000);}};
  // Small Firebase Storage wrapper for file attachments (e.g. a PDF attached to an admin message).
  // path is a storage path like 'admin_msgs/m123456.pdf'. storage.rules gates who may write/delete.
  const storage={
    upload:async(path,file,onProgress)=>{
      await signedIn();
      if(!(window.firebase&&firebase.storage))throw new Error('File storage is not set up for this app yet.');
      const ref=fbApp.storage().ref(path);
      return new Promise((res,rej)=>{
        const task=ref.put(file,{contentType:file.type||'application/pdf'});
        task.on('state_changed',snap=>{if(onProgress)try{onProgress(snap.totalBytes?snap.bytesTransferred/snap.totalBytes:0);}catch(e){}},rej,async()=>{try{res(await task.snapshot.ref.getDownloadURL());}catch(e){rej(e);}});
      });
    },
    remove:async path=>{try{await signedIn();if(window.firebase&&firebase.storage)await fbApp.storage().ref(path).delete();}catch(e){}}
  };
  window.addEventListener('plant-write-error',e=>{const t=document.getElementById('toast');const m=(e.detail&&e.detail.code==='permission-denied')?'This account is not allowed to save that. Ask the admin.':'A saved entry could not be sent to the server.';if(t){t.className='toast bad';t.textContent=m;t.hidden=false;setTimeout(()=>{t.hidden=true},8000);}else alert(m);});
  window.claude={use:async n=>{if(n==='db'){await signedIn();return db;}if(n==='user'){await signedIn();return user;}if(n==='downloads')return downloads;if(n==='storage')return storage;return null;}};
})();
