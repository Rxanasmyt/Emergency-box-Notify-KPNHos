(function(){'use strict';
let db=null,component=null,unsubscribers=[],_usersUnsub=null,_publicListening=false,_loginBoxesUnsub=null,_loginBoxesGen=0;
// EB-1 … EB-10 first, then any other name ("Trauma 1", "Trauma 2") in natural order
function _boxOrder(a,b){const e=x=>/^EB-\d+$/i.test(x.id)?0:1;return e(a)-e(b)||a.id.localeCompare(b.id,'th',{numeric:true});}
const C={boxes:'boxes',audit:'audit_log',users:'users',boxDrugs:'box_drugs',usageLog:'usage_log',appSettings:'app_settings',kpiEvents:'kpi_events',kpiInvestigations:'kpi_investigations',expiryActions:'expiry_actions',boxOpenActions:'box_open_actions',boxSheets:'box_sheets'};

// Called from componentDidMount — signs in anonymously and starts users listener
// so login can authenticate against ALL users in Firestore from any device
function initUsersOnly(comp){
  if(!window.EB_Firebase){
    console.warn('[Sync] Firebase not ready');
    // firebase-init.js failed entirely (CDN blocked, ad-blocker, invalid
    // config) — without this, state.users stays permanently empty with the
    // SAME "loading, please wait" symptom as a failed anonymous sign-in
    // below, but authInitError (doLogin()'s only signal to show a real error
    // instead) was never set for this specific failure mode, since it used
    // to require window.EB_Firebase to already exist before even reaching
    // the signInAnonymously().catch() that sets it.
    if(comp&&comp.setState)comp.setState({authInitError:true});
    return;
  }
  db=window.EB_Firebase.db;component=comp;
  if(_usersUnsub){return;} // already listening, just update component reference
  window.EB_Firebase.auth.signInAnonymously()
    .then(()=>{
      console.log('[Sync] Anon auth OK — starting users listener');
      if(component&&component.state&&component.state.authInitError)component.setState({authInitError:false});
      _startUsersListener();
    })
    .catch(err=>{
      console.warn('[Sync] Anon auth failed:',err.message);
      // without this, state.users stays permanently empty with no signal —
      // doLogin() would show "loading, please wait" forever, indistinguishable
      // from a slow network, with no way for the user to know it actually failed
      if(component&&component.setState)component.setState({authInitError:true});
      setTimeout(()=>{if(component===comp&&!_usersUnsub)initUsersOnly(comp);},8000);
    });
}

function _startUsersListener(){
  if(_usersUnsub)return;
  if(!db)return;
  // Seed hardcoded admin to Firestore if users collection is empty — this
  // one-time check + possible write MUST resolve before the onSnapshot
  // listener below attaches. Both used to fire back-to-back unsequenced: on a
  // genuinely fresh Firestore project the listener's own first (empty)
  // snapshot could land first and set component.state.users to [], so by the
  // time this .get() callback ran, component.state.users.length was already
  // 0 and the seed condition never fired — permanently skipping admin seeding
  // with no retry path (every future page load hits the same empty
  // collection and races the same way).
  // source:'server' is essential: offline with an empty cache, a default get()
  // resolves as an EMPTY snapshot, and the seed below would then be queued and
  // overwrite the real admin account once the device reconnected.
  // Waits 2.5 s at most: on a bad network the check takes 10 s and more, and
  // nobody could log in meanwhile although the accounts are on the device.
  const users0=(component&&component.state&&component.state.users)||[];
  const seeded=db.collection(C.users).limit(1).get({source:'server'}).then(snap=>{
    if(snap.empty&&users0.length){
      console.log('[Sync] Seeding users (admin)...');
      const ub=db.batch();
      users0.forEach(u=>{const{uid,...data}=u;const docId=uid||u.username;ub.set(db.collection(C.users).doc(docId),data);});
      return ub.commit().then(()=>console.log('[Sync] Users seeded.')).catch(err=>console.warn('[Sync] User seed failed:',err.message));
    }
  }).catch(()=>{});
  Promise.race([seeded,new Promise(r=>setTimeout(r,2500))]).then(()=>{
    if(_usersUnsub||!component)return; // guard against a concurrent initUsersOnly() call landing here twice
    _usersUnsub=_live('Users',(ok,bad)=>db.collection(C.users).onSnapshot(snap=>{
      ok();
      // an empty answer from this device's cache is not "every account was deleted"
      if(!component||(snap.empty&&snap.metadata&&snap.metadata.fromCache))return;
      const users=[],seen=new Set();
      snap.forEach(doc=>{
        const u={uid:doc.id,...doc.data()};
        // the login and every name on screen count on text; the console can leave a number or nothing
        ['username','password','role','status','dept'].forEach(k=>{if(u[k]!=null&&typeof u[k]!=='string')u[k]=typeof u[k]==='object'?'':String(u[k]);});
        u.name=typeof u.name==='object'?u.username:String(u.name||'').trim()||u.username;
        if(u.username&&!seen.has(u.username)){seen.add(u.username);users.push(u);}
      });
      component.setState({users,usersSynced:true});
    },bad));
  });
}

// Called after login — starts boxes/audit/boxDrugs listeners (users already active)
// Calls stopSync() first to prevent duplicate listeners if called more than once
function initFirebaseSync(comp){
  if(!window.EB_Firebase){console.warn('[Sync] Firebase not initialized');return;}
  stopSync(); // clear any previous listeners before starting new ones
  db=window.EB_Firebase.db;component=comp;
  console.log('[Sync] Initializing full sync...');
  // The server check can take many seconds on a bad network; cached boxes should
  // not wait for it. gen: a logout (or second login) meanwhile must not end with
  // these listeners running on the login screen, or running twice.
  const gen=++_syncGen;
  Promise.race([seedIfEmpty(),new Promise(r=>setTimeout(r,2500))]).catch(()=>{}).then(()=>{
    if(gen!==_syncGen)return;
    listenBoxes();listenAudit();listenBoxDrugs();_listenExpiryActionsInternal();_listenBoxOpenActionsInternal();
    console.log('[Sync] All listeners active.');
  });
}
// Keeps the dashboard's near-expiry alert list annotated with each
// incident's acknowledge/resolve status — started/stopped alongside
// boxes/audit/boxDrugs (not screen-scoped like the KPI listeners) since the
// dashboard, not an admin-only screen, is where this needs to be live.
function _listenExpiryActionsInternal(){
  const unsub=_live('ExpiryActions',(ok,bad)=>listenExpiryActions((rows,err)=>{
    if(err){bad(err);return;}
    ok();if(!component)return;
    const byId={};rows.forEach(r=>{byId[r.id]=r;});
    component.setState({expiryActions:byId,expiryActionsSynced:true});
  }));
  unsubscribers.push(unsub);
}
// Mirrors _listenExpiryActionsInternal above, for the dashboard's "opened
// box awaiting recall/replacement" list — same reasoning: needs to be live
// on the dashboard for every role, not just an admin-only screen.
function _listenBoxOpenActionsInternal(){
  const unsub=_live('BoxOpenActions',(ok,bad)=>listenBoxOpenActions((rows,err)=>{
    if(err){bad(err);return;}
    ok();if(!component)return;
    const byId={};rows.forEach(r=>{byId[r.id]=r;});
    component.setState({boxOpenActions:byId,boxOpenActionsSynced:true});
  }));
  unsubscribers.push(unsub);
}


// Login-screen live box status (no login yet). Reads ONLY the boxes
// collection and copies just the non-personal fields the login screen shows
// (stage/location/department/nearest expiry) — never preparer/checker names,
// drugs or lots. Gated on whenAuthReady() (page-boot Firestore access must
// wait for anonymous sign-in), stopped the moment a login succeeds (the
// authenticated listenBoxes() takes over), restarted on logout.
function startLoginBoxes(comp){
  if(!window.EB_Firebase||!comp)return;
  if(_loginBoxesUnsub)return;
  const gen=++_loginBoxesGen;
  whenAuthReady().then(()=>{
    if(gen!==_loginBoxesGen||_loginBoxesUnsub)return; // stopped or restarted while waiting for auth
    const ldb=window.EB_Firebase.db;
    _loginBoxesUnsub=ldb.collection(C.boxes).onSnapshot({includeMetadataChanges:true},snap=>{
      const boxes=[],all=[],cached=!!(snap.metadata&&snap.metadata.fromCache);
      if(cached&&snap.empty)return;
      snap.forEach(doc=>{
        const d=comp.cleanBox(doc.data());all.push({...d,id:doc.id});
        if(d.retired)return;
        boxes.push({id:doc.id,dept:d.dept||'',dispense:d.dispense||'',receiver:d.receiver||'',expiry:d.expiry||'',nearDrug:d.nearDrug||'',preparedAt:d.preparedAt||'',registeredAt:d.registeredAt||'',rejectedAt:d.rejectedAt||'',opened:!!d.openedAt});
      });
      boxes.sort(_boxOrder);
      if(!cached)comp._boxesArrived(all);
      // fromCache=true means the SDK is serving local data because it can't reach
      // the server right now — the login screen labels that so a stale status
      // is never mistaken for live.
      let at='';try{at=new Date().toLocaleTimeString('en-GB',{timeZone:'Asia/Bangkok',hour:'2-digit',minute:'2-digit',hour12:false});}catch(_){}
      comp.setState({loginBoxes:boxes,loginBoxesSynced:true,loginBoxesError:false,loginBoxesAt:at,loginBoxesCached:cached});
    },err=>{console.warn('[Sync] Login boxes error:',err.message);_loginBoxesUnsub=null;comp.setState({loginBoxesError:true});setTimeout(()=>{if(gen===_loginBoxesGen)startLoginBoxes(comp);},8000);});
  }).catch(()=>{if(gen===_loginBoxesGen)comp.setState({loginBoxesError:true});});
}
function stopLoginBoxes(){
  _loginBoxesGen++;
  if(_loginBoxesUnsub){_loginBoxesUnsub();_loginBoxesUnsub=null;}
}

// Called on logout — stops boxes/audit/boxDrugs; users listener stays active for next login
let _syncGen=0;
function stopSync(){_syncGen++;unsubscribers.forEach(fn=>fn());unsubscribers=[];_publicListening=false;}

// Called on componentWillUnmount — stops everything
function stopAll(){
  stopSync();
  stopLoginBoxes();
  _publicListening=false;
  if(_usersUnsub){_usersUnsub();_usersUnsub=null;}
  component=null;
}

// Called when viewing public box page (QR code scan) — no login required
let _pubRetry=0;
function _retryPublic(comp,boxId){clearTimeout(_pubRetry);_pubRetry=setTimeout(()=>{if(component!==comp)return;stopSync();startPublicSync(comp,boxId);},6000);}
function startPublicSync(comp, boxId) {
  if (!window.EB_Firebase) { console.warn('[Sync] Firebase not ready'); return; }
  if (!boxId) { console.warn('[Sync] startPublicSync called with no boxId'); return; }
  db = window.EB_Firebase.db; component = comp;
  if (_publicListening || unsubscribers.length) return; // already listening — just update component ref
  _publicListening = true; // set synchronously before async auth to prevent race on double-call
  window.EB_Firebase.auth.signInAnonymously()
    .then(() => {
      console.log('[Sync] Public sync: anon auth OK');
      // Scoped to the single scanned box — this page requires no login at all,
      // so without this every ordinary QR scan (a delivery person, a visiting
      // relative) streamed the live dispense/receiver/preparer/checker fields
      // AND full drug/lot/quantity data for EVERY box in every department to
      // that anonymous browser, not just the one scanned. firestore.rules'
      // accepted trust model is about a visitor actively probing Firestore
      // with devtools — this was a much larger, purely incidental exposure
      // with zero effort required to trigger it.
      // the pharmacy's answer to this opening (seen / new box sent), this box only
      let actId = '', actUnsub = null;
      const watchAct = b => {
        const id = b && b.openedAt && b.dispense && !b.receiver ? _boxOpenActionId(boxId, b.openedAt) : '';
        if (id === actId) return;
        actId = id; if (actUnsub) actUnsub(); actUnsub = null;
        if (component) component.setState({ pubOpenAct: null });
        if (id) actUnsub = db.collection(C.boxOpenActions).doc(id).onSnapshot(d => { if (component && actId === id) component.setState({ pubOpenAct: d.exists ? _row(d.data()) : null }); }, () => {});
      };
      const u1 = db.collection(C.boxes).doc(boxId).onSnapshot({ includeMetadataChanges: true }, doc => {
        if (!component) return;
        // Without signal and with nothing cached the SDK reports "does not
        // exist". Only the server may say that, or the page tells the ward a
        // real box was not found.
        if (!doc.exists && doc.metadata && doc.metadata.fromCache) { component.setState({ _publicLoadError: true }); return; }
        component.BOXES = doc.exists ? [component.cleanBox({ ...doc.data(), id: doc.id })] : [];
        component.setState({ _publicSynced: true });
        watchAct(component.BOXES[0]);
      }, err => { console.warn('[Sync] Public box error:', err.message); if (component) component.setState({ _publicLoadError: true }); _retryPublic(comp, boxId); });
      const u2 = db.collection(C.boxDrugs).doc(boxId).onSnapshot({ includeMetadataChanges: true }, doc => {
        if (!component || (!doc.exists && doc.metadata && doc.metadata.fromCache)) return;
        const d = doc.exists ? doc.data() : null;
        const bd = (d && d.drugs) ? { [d.boxId || boxId]: component.withHad(d.drugs) } : {};
        component.BOX_DRUGS = bd;
        component.setState({ boxDrugs: bd });
      }, err => { console.warn('[Sync] Public drugs error:', err.message); if (component) component.setState({ _publicLoadError: true }); _retryPublic(comp, boxId); });
      unsubscribers.push(u1, u2, () => watchAct(null));
    })
    .catch(err => { _publicListening = false; console.warn('[Sync] Public anon auth failed:', err.message); if (component) component.setState({ _publicLoadError: true }); _retryPublic(comp, boxId); });
}

// "Is it empty?" may only be answered by the server. A default get() resolves
// as an empty snapshot when the device is offline with nothing cached (new PC,
// cleared browser); the default boxes would then sit in the offline write queue
// and wipe every real box and drug lot on reconnect. source:'server' rejects
// instead, which the catch below turns into "do not seed".
async function seedIfEmpty(){
  if(!component||!db)return;
  // the defaults as they are now: the listeners may replace them before the answer comes
  const boxes0=component.BOXES,audit0=component.AUDIT,drugs0=component.buildBoxDrugs();
  try{
    const snap=await db.collection(C.boxes).limit(1).get({source:'server'});
    if(snap.empty){
      console.log('[Sync] Seeding defaults...');
      const batch=db.batch();
      boxes0.forEach(box=>{const ref=db.collection(C.boxes).doc(box.id);const{id,...data}=box;batch.set(ref,data);});
      await batch.commit();
      const ab=db.batch();
      audit0.filter(a=>a.date).forEach((a,i)=>{const ref=db.collection(C.audit).doc('audit-'+i);ab.set(ref,a);});
      await ab.commit();
    }
    // seed box_drugs separately — may be empty even when boxes exist
    const bdSnap=await db.collection(C.boxDrugs).limit(1).get({source:'server'});
    if(bdSnap.empty){
      console.log('[Sync] Seeding box_drugs...');
      const bd=drugs0;
      const bb=db.batch();
      Object.entries(bd).forEach(([boxId,drugs])=>{bb.set(db.collection(C.boxDrugs).doc(boxId),{boxId,drugs,updatedAt:firebase.firestore.FieldValue.serverTimestamp()});});
      await bb.commit();
      console.log('[Sync] box_drugs seeded.');
    }
  }catch(err){console.warn('[Sync] Seed failed (offline?):', err.message);}
}
// onSnapshot's error callback only fires for TERMINAL errors (Firestore's own
// SDK already retries transient network blips internally without surfacing
// them here) — so once it fires, that listener is dead for good with no
// automatic resubscribe. Every one of these must set _syncError so the app
// shell can show a persistent "real-time sync lost, refresh" banner instead
// of silently freezing BOXES/AUDIT/BOX_DRUGS at their last known value while
// still looking fully live. Mirrors the _publicLoadError flag startPublicSync
// already sets for the same class of failure on the public QR page.
// They now restart by themselves (3 s, 6 s, … at most every minute) and the
// banner goes away once every one of them delivers again.
let _down={};
function _listenerOk(label){
  if(!_down[label])return;
  delete _down[label];
  if(component&&!Object.keys(_down).length)component.setState({_syncError:false});
}
function _live(label,start){
  let unsub=null,timer=0,tries=0,stopped=false;
  const go=()=>{
    if(stopped)return;
    unsub=start(()=>{tries=0;_listenerOk(label);},err=>{
      if(stopped)return;
      console.warn(`[Sync] ${label} error:`,err.message);
      _down[label]=1;if(component)component.setState({_syncError:true});
      timer=setTimeout(()=>_signIn().then(go,()=>{if(!stopped)timer=setTimeout(go,15000);}),Math.min(60000,3000*2**tries++));
    });
  };
  go();
  return()=>{stopped=true;clearTimeout(timer);_listenerOk(label);if(unsub)unsub();};
}
function _signIn(){const a=window.EB_Firebase.auth;return a.currentUser?Promise.resolve():a.signInAnonymously();}
function listenBoxes(){
  // metadata changes tell when the server stops or starts confirming the data
  let first=true;
  const unsub=_live('Boxes',(ok,bad)=>db.collection(C.boxes).onSnapshot({includeMetadataChanges:true},snap=>{
    ok();
    if(!component)return;
    const cached=!!(snap.metadata&&snap.metadata.fromCache);
    component._dataState(cached);
    if(cached&&snap.empty)return; // nothing stored on this device yet: not "no boxes"
    if(!first&&!snap.docChanges().length){if(!cached&&component._boxesRaw)component._boxesArrived(component._boxesRaw);return;}
    first=false;
    const boxes=[];snap.forEach(doc=>{boxes.push(component.cleanBox({...doc.data(),id:doc.id}));});
    boxes.sort(_boxOrder);
    // always update BOXES even when empty — prevents stale data after deletion
    // boxesSynced flips true here so the app can gate its very first
    // post-login render behind a loading state instead of briefly showing
    // this.BOXES's blank class-property default (see showInitialBoxesLoading
    // in index.html's renderVals()), which looks identical to a freshly-
    // reset set of boxes.
    // a box taken out of use stays in Firestore for its history, but no screen,
    // count or alert may include it
    component._boxesRaw=boxes;if(!cached)component._boxesArrived(boxes);
    component.RETIRED=boxes.filter(b=>b.retired);
    component.BOXES=boxes.filter(b=>!b.retired);component.setState({boxesSynced:true});
    if(typeof component._syncChipStates==='function')component._syncChipStates();
    // expiry alerts depend on box fields too (dept/dispense/receiver), not just
    // box_drugs — without this, a plain dispense/return/register write (which
    // never touches box_drugs) left the dashboard's alert list showing stale
    // department/location context until some UNRELATED box_drugs write
    // anywhere in the system happened to trigger the listenBoxDrugs recompute.
    const _st=component.state||{};
    if(_st.authed&&window.EB_Notify){
      const _s=window.EB_Notify.loadSettings();
      const _a=window.EB_Notify.findExpiringDrugs(component,_s.thresholdDays);
      const _patch={expiryAlerts:_a};
      if(_a.length&&!_st.showExpiryBanner&&component._hasNewUrgentAlerts(_a))_patch.showExpiryBanner=true;
      component.setState(_patch);
    }
  },bad));
  unsubscribers.push(unsub);
}
// Newest first. Several entries are written within the same minute (a return
// writes two), so the server time decides the order inside a minute; an entry
// still on its way to the server has none yet and is the newest.
function _newestFirst(a,b){
  const ka=(a.date||'')+' '+(a.time||''),kb=(b.date||'')+' '+(b.time||'');
  if(ka!==kb)return kb<ka?-1:1;
  const ms=x=>x.createdAt===null?Infinity:x.createdAt&&x.createdAt.toMillis?x.createdAt.toMillis()-(+x.lag||0):0, // lag: written down that much after the save itself
    ma=ms(a),mb=ms(b);
  return ma===mb?0:mb-ma;
}
function listenAudit(){
  const unsub=_live('Audit',(ok,bad)=>db.collection(C.audit).orderBy('date','desc').limit(500).onSnapshot(snap=>{
    ok();
    if(!component)return;
    const logs=[];snap.forEach(doc=>{const d=_row(doc.data());const cat=d.cat||(d.action==='จ่าย'?'dispense':d.action==='รับคืน'?'return':'other');logs.push({...d,cat});});
    // Firestore orderBy('date') only sorts by date string — re-sort by date+time
    // so multiple events on the same day appear in true newest-first order
    logs.sort(_newestFirst);
    // always update audit even when empty
    component.AUDIT=logs;component.setState({auditLog:logs});
  },bad));
  unsubscribers.push(unsub);
}
function listenBoxDrugs(){
  const unsub=_live('BoxDrugs',(ok,bad)=>db.collection(C.boxDrugs).onSnapshot(snap=>{
    ok();
    if(!component||(snap.empty&&snap.metadata&&snap.metadata.fromCache))return;
    const bd={};snap.forEach(doc=>{const d=doc.data();const boxId=d.boxId||doc.id;if(boxId&&d.drugs)bd[boxId]=component.withHad(d.drugs);});
    // always update BOX_DRUGS — authoritative source for current Firestore data
    component.BOX_DRUGS=bd;
    component.setState({boxDrugsSynced:true}); // first-snapshot marker — gates the post-login "today's tasks" check
    // block state update entirely only while user is actively editing drug lots on the
    // Detail screen (editDrugs=true) — that editor has its own conflict check at save time.
    // this prevents listener from clobbering in-progress drug edits
    // all other screens (dashboard, detail, register, dispense, return) receive live updates
    const _st=component.state||{};
    const _editing=_st.editDrugs;
    if(!_editing){
      // _patch.boxDrugs must be a SEPARATE object from `bd`/component.BOX_DRUGS —
      // a real bug found by audit: this used to point _patch.boxDrugs straight at
      // `bd` (the same object just assigned to component.BOX_DRUGS above), so the
      // "preserve the in-progress local buffer" overwrite two lines below was
      // silently ALSO mutating component.BOX_DRUGS — the one property every other
      // screen (dashboard alerts, Detail, dispense/return, print) trusts as the
      // authoritative, server-synced source. A จพ.'s unsaved Stage 1/2 draft could
      // leak into component.BOX_DRUGS[regEB] and stay there — showing phantom
      // uncommitted data as if it were real Firestore truth — until some other,
      // unrelated box_drugs write happened to refresh that box's entry.
      const _patch={boxDrugs:Object.keys(bd).length?{...bd}:{}};
      // The register Stage 1/2 form uses this SAME boxDrugs key as its own live edit
      // buffer (setLotField/addLot/removeLot/toggleDrugVerified) but has no editDrugs
      // flag of its own — without this, any unrelated box_drugs write anywhere (a
      // dispense, return, or paperless usage-log entry on a DIFFERENT box) would
      // silently overwrite the whole boxDrugs map here, discarding a จพ.'s unsaved
      // in-progress lot/expiry typing for the box they're actively preparing.
      // Preserve just that one box's local buffer; every other box still gets the
      // fresh server data live.
      if(component._regTouched&&_st.formMode==='register'&&_st.regEB&&_st.boxDrugs&&_st.boxDrugs[_st.regEB]){
        _patch.boxDrugs[_st.regEB]=_st.boxDrugs[_st.regEB];
      }
      if(_st.authed&&window.EB_Notify){
        const _s=window.EB_Notify.loadSettings();
        const _a=window.EB_Notify.findExpiringDrugs(component,_s.thresholdDays);
        _patch.expiryAlerts=_a;
        if(_a.length&&!_st.showExpiryBanner&&component._hasNewUrgentAlerts(_a))_patch.showExpiryBanner=true;
      }
      component.setState(_patch);
    }
  },bad));
  unsubscribers.push(unsub);
}
// Firestore throws on an undefined field, before any promise exists: one missing
// department lost the whole entry without the warning a failed write gives.
// One audit/usage field saved as an object or list by a hand edit in the console
// used to take the whole screen down: such fields are dropped on the way in.
// Fields every screen treats as text. A number or true in one of them (typed in the
// console) made the register crash for everybody.
const TEXT=new Set('date time action person eb dept drug cat on out from less of text who boxId drugName hn patientName recordedAt recordedTime givenAt expiry cycle source by voidOf voidSource reason voidedAt voidedTime status ackBy ackAt note resolvedBy resolvedAt readyAt openedAt openedTime firstSeenAt type'.split(' '));
function _row(d){const o={};Object.keys(d||{}).forEach(k=>{const v=d[k];if(TEXT.has(k))o[k]=typeof v==='string'?v:typeof v==='number'?String(v):'';else if(v===null||typeof v!=='object'||typeof v.toMillis==='function'||k==='createdAt')o[k]=v;});return o;}
// one usage_log row; a row damaged in the console still shows a name and a number
function _use(doc){const u={id:doc.id,..._row(doc.data())};u.drugName=typeof u.drugName==='string'&&u.drugName?u.drugName:'ไม่ระบุชื่อยา';u.qty=Number.isFinite(+u.qty)?+u.qty:0;return u;}
function _defined(o){return Object.fromEntries(Object.entries(o).filter(([,v])=>v!==undefined));}
function logAudit(entry){
  // reject (not resolve) when Firebase never initialized — mirrors
  // syncUsers/deleteUser/returnBoxAndDrugsTx/logUsageListTx below. A silent
  // resolve() here used to make every write path built on it (_syncBox,
  // logAction, logBoxHist) report success while nothing was ever persisted,
  // if firebase-init.js failed to reach Firestore (blocked CDN, ad-blocker,
  // bad config) for the whole session.
  if(!db)return Promise.reject(new Error('no-db'));
  return db.collection(C.audit).add({..._defined(entry),createdAt:firebase.firestore.FieldValue.serverTimestamp()}).catch(err=>{console.error('[Sync] Audit write failed:',err.message);throw err;});
}
function syncBoxes(box){
  if(!box.id)return Promise.resolve();
  if(!db)return Promise.reject(new Error('no-db'));
  const{id,...data}=box;
  return db.collection(C.boxes).doc(id).set(data,{merge:true}).catch(err=>{console.error('[Sync] Box write failed:',err.message);throw err;});
}
// Saves of a person that have no answer yet. Logging out or reloading waits for them:
// the audit entry is written after the answer, under the name of whoever is logged in.
let _open=0;
// Account and settings writes are transactions too, for the same reason as the boxes:
// on a connection that hangs, set()/update() neither succeeds nor fails, and the change
// could land hours later (an old password or role coming back) with no audit entry.
// For a function that gives the same result when it is run twice.
// Without an answer it is run again after 2.5, 5, 10 and 20 s like _runTx: a password that
// had been changed was reported as "not saved", and its owner kept trying the old one.
// fn must read something first, so that a missing connection fails at once.
function _plainTx(fn,quiet){
  if(!quiet)_open++;
  const slow=quiet?0:setTimeout(_slowMsg,7000);let sent=false;
  const own=e=>/^[A-Z_]+$/.test((e&&e.code)||'');
  const go=()=>db.runTransaction(tx=>Promise.resolve(fn(tx)).then(r=>{sent=true;return r;}));
  const look=n=>e=>sent&&!own(e)&&n<(quiet?1:4)?new Promise(ok=>setTimeout(ok,(window.__ebRetry||2500)*2**n)).then(go).catch(look(n+1)):Promise.reject(e);
  return go().catch(look(0)).catch(e=>{if(sent&&!own(e)&&e)e.unsure=true;throw e;}).finally(()=>{clearTimeout(slow);if(!quiet)_open--;});
}
// Create a user. Two admins adding the same username at once: the second used to
// overwrite the first one's password and role.
function syncUsers(user){
  if(!db)return Promise.reject(new Error('no-db'));
  const{uid,...data}=user;
  const docId=uid||user.username;
  if(!docId){const err=new Error('syncUsers: missing uid and username');console.error('[Sync]',err.message);return Promise.reject(err);}
  const ref=db.collection(C.users).doc(docId);
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    if(s.exists)throw _txErr('USER_EXISTS','username นี้มีอยู่แล้ว');
    tx.set(ref,data);
  }),{sig:'user|'+JSON.stringify(data)}).catch(err=>{console.error('[Sync] User write failed:',err.message);throw err;});
}
// Change only the named fields of an EXISTING user, never the whole record, so a
// late write can not bring back a deleted account or an old password/role/status.
function patchUser(user,fields,quiet){
  if(!db)return Promise.reject(new Error('no-db'));
  const docId=user&&(user.uid||user.username);
  if(!docId)return Promise.reject(new Error('patchUser: missing uid and username'));
  const ref=db.collection(C.users).doc(docId);
  return _plainTx(tx=>tx.get(ref).then(s=>{
    if(!s.exists)throw _txErr('NO_USER','ไม่พบบัญชีนี้แล้ว อาจถูกลบไปจากเครื่องอื่น');
    tx.update(ref,fields);
  }),quiet).catch(err=>{console.error('[Sync] User patch failed:',err.message);throw err;});
}
function syncBoxDrugs(boxId,drugs){
  if(!db)return Promise.reject(new Error('no-db'));
  return db.collection(C.boxDrugs).doc(boxId).set({boxId,drugs,updatedAt:firebase.firestore.FieldValue.serverTimestamp()},{merge:true}).catch(err=>{console.error('[Sync] BoxDrugs write failed:',err.message);throw err;});
}
// All boxes and their drugs in one batch: either every box is reset or none is.
function resetBoxesBatch(boxes,drugs){
  if(!db)return Promise.reject(new Error('no-db'));
  const b=db.batch(),updatedAt=firebase.firestore.FieldValue.serverTimestamp();
  boxes.forEach(({id,...f})=>{
    b.set(db.collection(C.boxes).doc(id),{...f,updatedAt},{merge:true});
    b.set(db.collection(C.boxDrugs).doc(id),{boxId:id,drugs:drugs[id],updatedAt},{merge:true});
  });
  const slow=setTimeout(_slowMsg,7000);_open++;
  return b.commit().finally(()=>{clearTimeout(slow);_open--;}).catch(err=>{console.error('[Sync] Reset failed:',err.message);throw err;});
}
function deleteUser(user){
  if(!db)return Promise.reject(new Error('no-db'));
  const docId=user.uid||user.username;
  if(!docId)return Promise.reject(new Error('deleteUser: missing uid and username'));
  const ref=db.collection(C.users).doc(docId);
  return _plainTx(tx=>tx.get(ref).then(()=>{tx.delete(ref);})).catch(err=>{console.error('[Sync] User delete failed:',err.message);throw err;});
}
// setUserRole/toggleUserStatus/deleteUser's "keep at least 1 active admin"
// guard was previously a plain client-side count against state.users (a
// live-but-possibly-stale onSnapshot array) checked BEFORE the actual write
// — non-transactional, so two admins racing to demote/suspend/delete EACH
// OTHER at nearly the same moment could each independently see "the other
// one is still active" and both writes land, leaving zero active admins
// with no in-app recovery path. Re-reads the known admin docs fresh,
// atomically, inside the SAME transaction that performs the change, and
// aborts with LAST_ADMIN if fewer than one OTHER active admin would remain.
// action: 'fields' (role/status change, merges `fields`) or 'delete'.
//
// candidateUsernames is the current admin roster from the CALLER's
// state.users (a live-but-possibly-stale onSnapshot array) — NOT read via
// a live query inside the transaction. This is a real, confirmed
// constraint, not a design choice: Transaction.get() in this SDK version
// only accepts a single DocumentReference, never a Query — an earlier
// version of this function tried `tx.get(collection.where(...))` and it
// was NEVER actually exercised against real Firestore before shipping;
// tested directly against production with a throwaway test user doc, it
// threw `invalid-argument: Expected type 'DocumentReference', but it was:
// a custom Query object` on every single call, silently breaking every
// admin demote/suspend/delete action in production. Fixed by tx.get()-ing
// each admin's own DocumentReference individually instead.
// This still closes the actual race that mattered: two clients acting on
// the same two admin accounts both read/write documents from this same
// known set, so Firestore's normal transaction conflict detection (a
// transaction that read a document since modified by another committed
// transaction is automatically retried with fresh data) still forces the
// second-to-commit transaction to re-evaluate against the first one's
// result — role AND status are both re-checked fresh per doc inside the
// transaction (not trusted from the possibly-stale candidate list), so a
// candidate that turns out to no longer be an active admin by commit time
// is correctly excluded. The only residual gap is a roster GAIN/LOSS
// exactly in the moment between the caller reading state.users and the
// transaction starting (a newly-promoted admin not yet in the candidate
// list, or a newly-demoted one still in it) — a materially different,
// far narrower race than the one this function exists to close, and
// self-corrects on the admin list's next live update.
function guardedAdminChangeTx(username,candidateUsernames,action,fields){
  if(!db)return Promise.reject(new Error('no-db'));
  const userRef=db.collection(C.users).doc(username);
  const usernames=Array.from(new Set([...(candidateUsernames||[]),username]));
  const refs=usernames.map(u=>db.collection(C.users).doc(u));
  return _plainTx(tx=>Promise.all(refs.map(r=>tx.get(r))).then(snaps=>{
    let activeOthers=0;
    snaps.forEach(snap=>{
      if(!snap.exists||snap.id===username)return;
      const d=snap.data();
      if(d.role==='admin'&&(d.status||'active')==='active')activeOthers++;
    });
    if(activeOthers===0){const err=new Error('ต้องมีแอดมินที่ใช้งานได้อย่างน้อย 1 คนเสมอ');err.code='LAST_ADMIN';throw err;}
    if(action==='delete')tx.delete(userRef);
    // deleted on another device meanwhile: writing would leave an account with only a role
    else if(!snaps.find(x=>x.id===username).exists)throw _txErr('NO_USER','ไม่พบบัญชีนี้แล้ว อาจถูกลบไปจากเครื่องอื่น');
    else tx.set(userRef,fields,{merge:true});
  })).catch(err=>{if(err.code!=='LAST_ADMIN')console.error('[Sync] guardedAdminChangeTx failed:',err.message);throw err;});
}
// Atomically marks a box returned AND decrements its box_drugs quantities in one
// Firestore transaction, reading both docs fresh at commit time (never the
// client's local cache). This closes two races the plain set()/merge() writes
// could not: (1) two staff returning the SAME box — the transaction re-reads
// server state and rejects with NOT_OUT if it's already been returned, instead
// of silently overwriting whoever returned it first; (2) concurrent quantity
// decrements on the same box_drugs doc from two devices — each transaction
// decrements from whatever the server currently holds, so both decrements
// compose correctly instead of the slower write clobbering the faster one.
// Also guarantees the box-status write and the drug-decrement write succeed or
// fail together, so a partial failure can never leave one persisted without
// the other.
// Order-independent text form of a drugs array. Firestore hands map keys back in
// its own order, so a plain JSON.stringify can call identical data different.
// `had` never counts: the app shows it from its own DRUGS list (withHad).
// `verified` is left out on request: ticking it is not a change to the stock.
function _canonDrugs(drugs,skipVerified){
  const c=v=>Array.isArray(v)?v.map(c):v&&typeof v==='object'?Object.keys(v).sort().reduce((o,k)=>{if(v[k]!==undefined&&k!=='had'&&!(skipVerified&&k==='verified'))o[k]=c(v[k]);return o;},{}):v;
  return JSON.stringify(c(component&&component.withHad?component.withHad(drugs):drugs||[]));
}
// Every box transaction runs through this. When a save reaches the server but the
// answer is lost on the way back, the SDK runs the function again against data that
// already holds the change, and it was refused ("already returned", "box changed"):
// the user was told it had failed and entered it a second time. `op` on the box marks
// the save, so the second run recognises its own work and returns the same result.
// done(tx,op): where the mark is kept on another record than the box. quiet: background work.
function _slowMsg(){if(component&&component.flash)component.flash('สัญญาณช้า กำลังบันทึกอยู่ อย่าเพิ่งปิดหน้านี้');}
// sig: what is being saved. When every try ended without an answer the person is told it
// failed and saves again; the same sig then carries on with the same mark, so a save that
// did get through is recognised instead of being entered twice (or refused).
const _lost={};
// When the last save really went out (ms), not when its answer came back: that can be
// most of a minute later, and the audit entry then stood after what others did meanwhile.
let _sentAt=0;
function _runTx(ref,fn,{done,quiet,sig}={}){
  if(!quiet)_open++;
  const old=sig&&_lost[sig];let op=old?old.op:db.collection(C.boxes).doc().id,wrote=!!old,last=old&&old.last,sent=old&&old.sent;
  const slow=quiet?0:setTimeout(_slowMsg,7000);
  const own=e=>/^[A-Z_]+$/.test((e&&e.code)||''); // our own refusals are in capitals
  const go=()=>db.runTransaction(tx=>{
    let w=false;
    const run=()=>{
      w=false;let before=[];const t={get:r=>tx.get(r).then(s=>{if(ref&&r.path===ref.path&&s.exists)before=s.data().ops;return s;})};
      ['set','update','delete'].forEach(k=>{t[k]=(...x)=>{w=true;tx[k](...x);return t;};});
      return fn(t,op).then(r=>{if(w){if(!done)tx.set(ref,{op,ops:[...(Array.isArray(before)?before:[]).slice(-7),op]},{merge:true});wrote=true;last=r;sent=Date.now();}return r;});
    };
    if(!wrote)return run();
    return (done?done(tx,op):tx.get(ref).then(s=>{const b=s.exists?s.data():{};return b.op===op?1:Array.isArray(b.ops)&&b.ops.includes(op)?2:0;})).then(mine=>{
      if(done||!old||op!==old.op)return mine?last:run();
      if(mine===1)return last;
      // Pressed again, but the box has been saved since. Where the same step is possible
      // once more (it came back and was verified again) this is a new one, under a mark of
      // its own; where it is refused, it is the one that was already saved.
      const was=op,res=last;op=db.collection(C.boxes).doc().id;
      return mine?run().then(r=>{if(w)return r;op=was;return res;},e=>{if(!own(e))throw e;op=was;return res;}):run();
    });
  });
  // no answer although something was sent: look again (after 2.5, 5, 10 and 20 s) before saying
  // it failed, or a save that did get through stays without its audit entry. Once is enough
  // for background marks and on the QR page, which holds the entry and tries again itself.
  const looks=quiet||(component&&component.state&&component.state.publicView)?1:4;
  const look=n=>e=>wrote&&!own(e)&&n<looks?new Promise(ok=>setTimeout(ok,(window.__ebRetry||2500)*2**n)).then(go).catch(look(n+1)):Promise.reject(e);
  return go().catch(look(0)).then(r=>{if(sig)delete _lost[sig];if(!quiet)_sentAt=sent||Date.now();return r;},e=>{
    if(sig){if(wrote&&!own(e))_lost[sig]={op,last,sent};else delete _lost[sig];}
    if(wrote&&!own(e)&&e)e.unsure=true; // it may have been saved all the same
    throw e;
  }).finally(()=>{clearTimeout(slow);if(!quiet)_open--;});
}
function _txErr(code,msg){const e=new Error(msg);e.code=code;return e;}
// One atomic, guarded change to a box (and optionally its drugs). Used by
// register Stage 1/2, reject, reopen and dispense. Two reasons it is a
// transaction and not two set() calls: (1) `expect` is checked against the
// SERVER copy, so two devices can no longer both dispense the same box and
// overwrite each other; (2) a transaction fails when there is no connection,
// whereas set() waits forever offline and then lands later with no audit entry.
// expect: {field: value the user was looking at}; expectDrugs: same for lots.
function boxTx(boxId,expect,boxFields,drugs,expectDrugs){
  if(!db)return Promise.reject(new Error('no-db'));
  const boxRef=db.collection(C.boxes).doc(boxId);
  const drugsRef=db.collection(C.boxDrugs).doc(boxId);
  return _runTx(boxRef,tx=>Promise.all([tx.get(boxRef),drugs?tx.get(drugsRef):null]).then(([boxSnap,drugsSnap])=>{
    const live=boxSnap.exists?boxSnap.data():{};
    if(Object.keys(expect||{}).some(k=>(live[k]||'')!==(expect[k]||'')))throw _txErr('BOX_CHANGED','box changed');
    if(drugs){
      const liveDrugs=(drugsSnap.exists?drugsSnap.data().drugs:null)||[];
      if(expectDrugs&&_canonDrugs(liveDrugs,true)!==_canonDrugs(expectDrugs,true))throw _txErr('DRUGS_CHANGED','drugs changed');
      tx.set(drugsRef,{boxId,drugs,updatedAt:firebase.firestore.FieldValue.serverTimestamp()},{merge:true});
    }
    tx.set(boxRef,boxFields,{merge:true});
  }),{sig:'box|'+JSON.stringify([boxId,{...boxFields,preparedTime:0,verifiedTime:0,dispensedTime:0},drugs||0])}).catch(err=>{if(err.code!=='BOX_CHANGED'&&err.code!=='DRUGS_CHANGED')console.error('[Sync] boxTx failed:',err.message);throw err;});
}
const SHEET_FIELDS=['dept','mfg','preparer','preparedAt','preparedTime','checker','registeredAt','verifiedTime','dispense','dispenser','dispensedTime','openedAt','openedTime','cycle'];
// expectDrugs (optional): the lots the user recorded usage against. Usage is
// addressed by array position, so if someone edited the box meanwhile the same
// position can be a different lot; that is refused instead of guessed.
// log ({by,date,time}): also append one usage_log row per drug that was used, so
// usage entered at return counts in the usage summary like the wards' QR entries.
function returnBoxAndDrugsTx(boxId,boxFields,usageMap,expectDrugs,log){
  if(!db)return Promise.reject(new Error('no-db'));
  const boxRef=db.collection(C.boxes).doc(boxId);
  const drugsRef=db.collection(C.boxDrugs).doc(boxId);
  return _runTx(boxRef,(tx,op)=>Promise.all([tx.get(boxRef),tx.get(drugsRef)]).then(([boxSnap,drugsSnap])=>{
    const boxData=boxSnap.exists?boxSnap.data():{};
    const isOut=!!(boxData.dispense&&!boxData.receiver);
    if(!isOut){const err=new Error('กล่องนี้ไม่ได้อยู่ในสถานะจ่ายออกแล้ว (อาจถูกรับคืนไปแล้วโดยผู้อื่น)');err.code='NOT_OUT';throw err;}
    const drugs=(drugsSnap.exists?drugsSnap.data().drugs:null)||[];
    Object.keys(usageMap||{}).forEach(di=>Object.keys(usageMap[di]||{}).forEach(li=>{
      const used=usageMap[di][li]||0;if(!used)return;
      const d=drugs[di],l=d&&(d.lots||[])[li];
      const e=expectDrugs&&expectDrugs[di],el=e&&(e.lots||[])[li];
      if(!l||used>(l.qty||0)||(expectDrugs&&(!el||e.name!==d.name||(el.expiry||'')!==(l.expiry||''))))throw _txErr('DRUGS_CHANGED','drugs changed');
    }));
    // what the box was like just before, so a return entered for the wrong box can be
    // taken back (undoTx). Gone as soon as the drugs are edited; Stage 1 clears `receiver`.
    const was={},rows=[];
    Object.keys(boxFields).forEach(k=>{was[k]=boxData[k]===undefined?(k==='check'?null:''):boxData[k];});
    if(log)drugs.forEach((d,di)=>{
      const qty=Object.values((usageMap||{})[di]||{}).reduce((n,q)=>n+(q||0),0);
      if(!(qty>0))return;
      const row=db.collection(C.usageLog).doc();rows.push(row.id);
      tx.set(row,{boxId,dept:boxData.dept||'',drugName:d.name,qty,hn:log.hn||'',patientName:log.patient||'',source:'return',by:log.by||'',recordedAt:log.date,recordedTime:log.time,createdAt:firebase.firestore.FieldValue.serverTimestamp()});
    });
    // the finished sheet goes into the folder (box_sheets) in the same transaction, so a
    // round can never be returned without it. No HN or names: `rows` point to usage_log.
    // `drugs` = before the usage entered here, `used` = that usage by drug and lot position.
    const used={};Object.keys(usageMap||{}).forEach(di=>{const m={};Object.keys(usageMap[di]||{}).forEach(li=>{if(usageMap[di][li]>0)m[li]=usageMap[di][li];});if(Object.keys(m).length)used[di]=m;});
    const sheet={boxId,receiver:boxFields.receiver||'',retDate:boxFields.retDate||'',drugs,used,rows,filedBy:(log&&log.by)||'',filedAt:log?`${log.date} ${log.time}`:'',createdAt:firebase.firestore.FieldValue.serverTimestamp()};
    SHEET_FIELDS.forEach(k=>{sheet[k]=typeof boxData[k]==='string'?boxData[k]:'';});
    if(!sheet.openedAt)sheet.openedTime=sheet.cycle=''; // left over from an earlier round
    // the ward's own check of this box, as it stood when the box came back
    const c=boxData.check;if(c&&typeof c==='object'&&(c.date||'')>=(boxData.dispense||''))sheet.check=c;
    const nu=boxData.noUse;if(nu&&typeof nu==='object'&&sheet.openedAt&&(nu.k||'')===(boxData.cycle||''))sheet.noUse=nu;
    tx.set(db.collection(C.boxSheets).doc(op),sheet);
    tx.update(boxRef,{...boxFields,retTime:log?`${log.date} ${log.time}`:'',undoRet:{was,drugs,used,rows,sheet:op,date:(log&&log.date)||''}});
    let updatedDrugs=null;
    if(drugs.length>0){
      // every returned box needs จพ. to restock/re-check and a pharmacist to
      // re-verify before it can go out again — a box that was just out and used
      // is no longer guaranteed full/verified, so unverify every drug here in
      // the same transaction as the quantity decrement (caller resets
      // preparedAt/registeredAt on the box doc via boxFields for the same reason)
      updatedDrugs=drugs.map((d,di)=>({
        ...d,
        verified:false,
        lots:(d.lots||[]).map((l,li)=>({...l,qty:Math.max(0,(l.qty||0)-(((usageMap||{})[di]||{})[li]||0))})).filter(l=>l.qty>0),
      }));
      tx.set(drugsRef,{boxId,drugs:updatedDrugs,updatedAt:firebase.firestore.FieldValue.serverTimestamp()},{merge:true});
    }
    return {drugs:updatedDrugs};
  }),{sig:'ret|'+JSON.stringify([boxId,boxFields,usageMap||0,(log&&log.hn)||''])}).catch(err=>{if(err.code!=='NOT_OUT'&&err.code!=='DRUGS_CHANGED')console.error('[Sync] returnBoxAndDrugsTx failed:',err.message);throw err;});
}
// Detail screen's drug/lot editor (saveEditDrugs() in index.html) — was
// previously a plain overwrite of the whole box_drugs.drugs[] array, with a
// client-side "did the data change since I started editing" check performed
// BEFORE that write (comparing against a snapshot taken when editing
// started). A real concurrent write (a return, a paperless usage-log entry)
// landing in the sub-second gap between that check and the write itself was
// never caught, letting the editor silently overwrite a real quantity
// decrement that happened in that gap. Now a genuine transaction: re-reads
// box_drugs fresh at commit time and compares against the same
// editing-started snapshot (expectedDrugs) ATOMICALLY inside the
// transaction, closing that race the same way returnBoxAndDrugsTx/
// logUsageListTx already close theirs. boxFields (expiry/nearDrug) is
// optional and applied to the boxes doc in the same transaction.
// canVerify=false (technician): refused if the box is verified by commit time.
function saveEditDrugsTx(boxId,expectedDrugs,newDrugs,boxFields,canVerify){
  if(!db)return Promise.reject(new Error('no-db'));
  const boxRef=db.collection(C.boxes).doc(boxId);
  const drugsRef=db.collection(C.boxDrugs).doc(boxId);
  return _runTx(boxRef,tx=>Promise.all([tx.get(drugsRef),tx.get(boxRef)]).then(([drugsSnap,boxSnap])=>{
    if(!canVerify&&boxSnap.exists&&boxSnap.data().registeredAt)throw _txErr('BOX_VERIFIED','box is verified');
    const liveDrugs=(drugsSnap.exists?drugsSnap.data().drugs:null)||[];
    if(_canonDrugs(liveDrugs)!==_canonDrugs(expectedDrugs)){
      const err=new Error('ข้อมูลยาของกล่องนี้เปลี่ยนไประหว่างที่คุณแก้ไข');err.code='CONCURRENT_CHANGE';throw err;
    }
    tx.set(drugsRef,{boxId,drugs:newDrugs,updatedAt:firebase.firestore.FieldValue.serverTimestamp()},{merge:true});
    tx.update(boxRef,{...boxFields,undoRet:null});
  }),{sig:'edit|'+JSON.stringify([boxId,newDrugs,boxFields||0])}).catch(err=>{if(err.code!=='CONCURRENT_CHANGE'&&err.code!=='BOX_VERIFIED')console.error('[Sync] saveEditDrugsTx failed:',err.message);throw err;});
}
// Admin: a new box, or the standard list (drugs + quantities) of an existing one.
// The lists are compared with what was on screen, and a box that is out is never
// touched: ward usage is addressed by position in this list. `had` = {name:bool}
// to carry over to the same drug in the `others` boxes.
function saveBoxStdTx(boxId,{create,expect,drugs,fields,had,others}){
  if(!db)return Promise.reject(new Error('no-db'));
  const at=firebase.firestore.FieldValue.serverTimestamp(),dr=id=>db.collection(C.boxDrugs).doc(id),boxRef=db.collection(C.boxes).doc(boxId),ids=Object.keys(had||{}).length?others||[]:[];
  return _runTx(boxRef,tx=>Promise.all([tx.get(boxRef),tx.get(dr(boxId)),...ids.map(id=>tx.get(dr(id)))]).then(([box,own,...rest])=>{
    const b=box.exists?box.data():null;
    if(create){if(b||own.exists)throw _txErr('BOX_EXISTS','box exists');}
    else{
      if(!b)throw _txErr('DRUGS_CHANGED','box missing');
      if(b.dispense&&!b.receiver)throw _txErr('BOX_OUT','box is out');
      if(_canonDrugs((own.exists&&own.data().drugs)||[],true)!==_canonDrugs(expect,true))throw _txErr('DRUGS_CHANGED','drugs changed');
    }
    tx.set(dr(boxId),{boxId,drugs,updatedAt:at},{merge:true});
    if(fields||!create)tx.set(boxRef,{...fields,...(create?{}:{undoRet:null})},{merge:true});
    rest.forEach((s,i)=>{const l=s.exists&&s.data().drugs;if(Array.isArray(l))tx.set(dr(ids[i]),{drugs:l.map(d=>d&&Object.prototype.hasOwnProperty.call(had,d.name)?{...d,had:had[d.name]}:d),updatedAt:at},{merge:true});});
  }),{sig:'std|'+JSON.stringify([boxId,drugs,{...fields,stdAt:0},had||0])}).catch(err=>{if(!err.code||!/^(BOX_|DRUGS_)/.test(err.code))console.error('[Sync] saveBoxStdTx failed:',err.message);throw err;});
}
// Out of use / back in use. Either way the box has to be prepared and verified again.
function setBoxRetiredTx(boxId,retired){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    if(!s.exists)throw _txErr('BOX_GONE','box missing');
    const b=s.data();if(b.dispense&&!b.receiver)throw _txErr('BOX_OUT','box is out');
    tx.update(ref,{retired:!!retired,preparedAt:'',registeredAt:'',checker:'',prepStartedAt:'',verifyStartedAt:'',rejectedAt:'',rejectedReason:'',rejectedItems:[]});
  }),{sig:'off|'+boxId+'|'+!!retired});
}
// The name is the record id, so a new name is a new record: box and drugs are
// copied, the old record stays (history, old QR) and points to the new one. The
// label in the box still shows the old name, so it has to be verified again.
function renameBoxTx(oldId,newId){
  if(!db)return Promise.reject(new Error('no-db'));
  const at=firebase.firestore.FieldValue.serverTimestamp(),b=id=>db.collection(C.boxes).doc(id),d=id=>db.collection(C.boxDrugs).doc(id);
  const clear={preparedAt:'',registeredAt:'',checker:'',prepStartedAt:'',verifyStartedAt:'',undoRet:null};
  return _runTx(b(oldId),tx=>Promise.all([tx.get(b(oldId)),tx.get(d(oldId)),tx.get(b(newId)),tx.get(d(newId))]).then(([ob,od,nb,nd])=>{
    if(nb.exists||nd.exists)throw _txErr('BOX_EXISTS','name in use');
    if(!ob.exists||ob.data().retired)throw _txErr('BOX_GONE','box missing');
    const o=ob.data();if(o.dispense&&!o.receiver)throw _txErr('BOX_OUT','box is out');
    const drugs=((od.exists&&od.data().drugs)||[]).map(x=>x&&typeof x==='object'?{...x,verified:false}:x);
    tx.set(b(newId),{...o,...clear});tx.set(d(newId),{boxId:newId,drugs,updatedAt:at});
    tx.update(b(oldId),{...clear,retired:true,renamedTo:newId});
  }),{sig:'name|'+oldId+'|'+newId});
}
// Dispensed or returned the wrong box: which correction is possible now.
// why: '' = possible, 'opened'/'checked' = the ward already has it in its hands,
// 'gone' = no record of the state before the return any more.
function undoInfo(b){
  if(!b||b.retired)return null;
  if(b.dispense&&!b.receiver)return{k:'out',why:b.openedAt?'opened':b.check?'checked':''};
  if(!b.receiver||!b.dispense||b.preparedAt||b.registeredAt)return null; // Stage 1 clears dispense and receiver
  return{k:'return',why:b.undoRet&&b.undoRet.was?'':'gone'};
}
const RETURNED=['รับคืนกล่องเข้าห้องยาแล้ว','แลกกล่องใหม่ให้หน่วยงานแล้ว']; // closes the "box opened" job at a return (index.html _closeOpened)
// kind: 'dispense' (back to ready in the pharmacy), 'dept' (right box, wrong ward),
// 'return' (out again as before, drugs and the usage entered at the return included).
// Only the latest step of a box; seen = {dispense,receiver,dept} on the screen.
function undoTx(boxId,kind,info,seen){
  if(!db)return Promise.reject(new Error('no-db'));
  const boxRef=db.collection(C.boxes).doc(boxId),drugsRef=db.collection(C.boxDrugs).doc(boxId),use=id=>db.collection(C.usageLog).doc(id);
  return _runTx(boxRef,tx=>tx.get(boxRef).then(s=>{
    const b=s.exists?s.data():{},can=undoInfo(b);
    if(!can||can.why||(can.k==='return')!==(kind==='return')||['dispense','receiver','dept'].some(k=>(b[k]||'')!==(seen[k]||'')))throw _txErr('BOX_CHANGED','box changed');
    if(kind==='dept'){tx.update(boxRef,{dept:info.dept});return{box:{dept:info.dept}};}
    if(kind==='dispense'){
      if(!b.registeredAt)throw _txErr('BOX_CHANGED','not verified');
      const f={dispense:'',dispenser:'',receiver:'',retDate:''};
      tx.update(boxRef,f);return{box:f};
    }
    const u=b.undoRet,ids=u.rows||[],actRef=u.was.openedAt?db.collection(C.boxOpenActions).doc(_boxOpenActionId(boxId,u.was.openedAt)):null;
    return Promise.all([actRef?tx.get(actRef):null,...ids.flatMap(id=>[tx.get(use(id)),tx.get(use('void_'+id))])]).then(([act,...r])=>{
      const ts=firebase.firestore.FieldValue.serverTimestamp(),f={...u.was,undoRet:null},a=act&&act.exists?act.data():null,less=[];
      ids.forEach((id,i)=>{
        const row=r[i*2].exists?r[i*2].data():null;
        if(!row||r[i*2+1].exists)return; // already cancelled on its own
        less.push(`${row.drugName} ใช้ ${row.qty}`);
        tx.set(use('void_'+id),{boxId,dept:row.dept||'',drugName:row.drugName||'',qty:-row.qty,hn:row.hn||'',patientName:row.patientName||'',source:'void',voidSource:'return',voidOf:id,cycle:'',by:info.by||'',reason:'ยกเลิกการรับคืน: '+(info.reason||''),voidedAt:info.date,voidedTime:info.time,restored:true,recordedAt:row.recordedAt,recordedTime:row.recordedTime||'',createdAt:ts});
      });
      tx.set(drugsRef,{boxId,drugs:u.drugs||[],updatedAt:ts},{merge:true});
      // the opening is not dealt with after all
      if(a&&a.status==='resolved'&&RETURNED.includes(a.action)&&(a.cycle||'')===(u.was.cycle||b.cycle||''))tx.update(actRef,{status:'acknowledged',action:'',resolvedBy:'',resolvedAt:'',...(a.ackBy?{}:{ackBy:info.by||'',ackAt:`${info.date} ${info.time}`}),updatedAt:ts});
      if(u.sheet)tx.update(db.collection(C.boxSheets).doc(u.sheet),{void:{by:info.by||'',reason:info.reason||'',date:info.date||'',time:info.time||''}});
      tx.update(boxRef,f);
      return{box:f,drugs:u.drugs||[],retDay:u.date||'',less:less.join(', ')};
    });
  }),{sig:'undo|'+JSON.stringify([boxId,kind,seen,info.dept||''])}).catch(err=>{if(err.code!=='BOX_CHANGED')console.error('[Sync] undoTx failed:',err.message);throw err;});
}
// Paperless usage logging: a ward scans the box QR and records what was used on
// one patient, one or several drugs at a time. One transaction for the whole
// list, so it is saved completely or not at all. Reads box + box_drugs fresh at
// commit time (two people logging on the same box compose correctly), refuses
// if the box is no longer out, if a lot is not the one that was on screen, or
// if there is less left than asked for (never clamps). Sets openedAt on the
// first use of a dispense cycle and appends one permanent usage_log entry per
// drug (append-only, see firestore.rules).
// items: [{drugIdx,lotIdx,qty,name,expiry}]
// Ward reports the box as opened before any drug is written down. Same cycle
// marks as the first usage entry; a box that is already open stays as it is.
// Delivery state of the two urgent LINE messages, see _sendLine in index.html.
function _lineNew(k){return {k,s:'wait',n:0,ms:Date.now(),at:Date.now()};}
// 'busy' = claim it: false when it is sent already, belongs to an older event, or
// another device took it less than 90 seconds ago (a phone may die while sending).
function lineTx(boxId,field,k,s){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(d=>{
    const l=d.exists&&d.data()[field];
    if(!l||l.k!==k||l.s==='sent')return false;
    if(s==='busy'&&(l.n>=5||(l.s==='busy'&&Math.abs(Date.now()-l.ms)<90000)))return false;
    tx.update(ref,{[field]:{...l,s,ms:Date.now(),n:(l.n||0)+(s==='busy'?1:0)}});
    return true;
  }),{quiet:true});
}
// One reminder for an opening or a problem nobody at the pharmacy has acknowledged.
// Resolves to the box when this device may send it, false when it was seen, sent or
// is over. undo: GitHub did not take it, another try later (3 at most).
function remindTx(boxId,field,k,undo){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(d=>{
    const b=d.exists?d.data():{},l=b[field],c=b.check;
    if(!l||l.k!==k)return false;
    if(undo){tx.update(ref,{[field]:{...l,r:0}});return true;}
    if(l.s!=='sent'||l.r||(l.rn||0)>=3||!b.dispense||b.receiver)return false;
    if(field==='lineBad'?!c||c.ok!==false||c.ack:!b.openedAt)return false;
    return (field==='lineBad'?Promise.resolve(null):tx.get(db.collection(C.boxOpenActions).doc(_boxOpenActionId(boxId,b.openedAt)))).then(a=>{
      const x=a&&a.exists?a.data():null;
      if(x&&(!x.cycle||!b.cycle||x.cycle===b.cycle)&&x.status&&x.status!=='none')return false;
      tx.update(ref,{[field]:{...l,r:Date.now(),rn:(l.rn||0)+1}});
      return {...b,id:boxId};
    });
  }),{quiet:true});
}
// The box keeps its own nearest expiry (the login screen reads only the box). When the
// ward empties the lot that expires first, or gets it back, that date moves too.
function _nearOf(id,was,drugs){
  if(!component||!component.regNearISOof)return {};
  const now=component.regNearISOof(id,{[id]:drugs})||'';
  return now===(was||'')?{}:{expiry:now,nearDrug:now?component.nearDrugOf(id,{[id]:drugs}):''};
}
// round = `_roundOf(box)` on the phone when the ward confirmed. An entry that waited for a
// signal must not land in a later round of the same box at the same ward.
function _roundOf(b){return `${b.dispense||''}|${b.dispensedTime||''}`;}
function _checkRound(b,round){if(round!==undefined&&round!==_roundOf(b))throw _txErr('NOT_OUT','กล่องนี้ถูกรับคืนและจ่ายออกรอบใหม่แล้ว รายการนี้ยังไม่ได้บันทึก กรุณาแจ้งห้องยา');}
function openBoxTx(boxId,dept,date,time,round){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId),cycle=db.collection(C.usageLog).doc().id;
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    const b=s.exists?s.data():{};
    if(!(b.dispense&&!b.receiver)||(b.dept||'')!==dept)throw _txErr('NOT_OUT','กล่องนี้ไม่ได้อยู่ที่หน่วยงานนี้แล้ว — รีเฟรชหน้าแล้วลองใหม่');
    _checkRound(b,round);
    if(b.openedAt)return {openedNow:false,openedAt:b.openedAt,openedTime:b.openedTime||'',cycle:b.cycle||''};
    const box={openedAt:date,openedTime:time,cycle,usedAt:'',lineOpen:_lineNew(cycle)};
    tx.update(ref,box);
    return {openedNow:true,openedAt:date,openedTime:time,cycle,box:{...b,...box}};
  }),{sig:'open|'+boxId+'|'+round});
}
// givenAt ('YYYY-MM-DD HH:MM', '' = now): when the drug was given, if it is written
// down later. recordedAt stays the time of writing, every report goes by that.
function logUsageListTx(boxId,dept,items,hn,patientName,recordedAt,recordedTime,givenAt='',sig='',by='',round){
  if(!db)return Promise.reject(new Error('no-db'));
  if(!items||!items.length||items.some(it=>!(it.qty>0)))return Promise.reject(_txErr('BAD_QTY','จำนวนต้องมากกว่า 0'));
  const boxRef=db.collection(C.boxes).doc(boxId);
  const drugsRef=db.collection(C.boxDrugs).doc(boxId);
  const row=(op,i)=>db.collection(C.usageLog).doc(op+'_'+i);
  return _runTx(boxRef,(tx,op)=>Promise.all([tx.get(boxRef),tx.get(drugsRef)]).then(([boxSnap,drugsSnap])=>{
    const boxData=boxSnap.exists?boxSnap.data():{};
    if(!(boxData.dispense&&!boxData.receiver)||(dept&&(boxData.dept||'')!==dept))throw _txErr('NOT_OUT','กล่องนี้ไม่ได้อยู่ที่หน่วยงานนี้แล้ว — รีเฟรชหน้าแล้วลองใหม่');
    _checkRound(boxData,round);
    const drugs=((drugsSnap.exists?drugsSnap.data().drugs:null)||[]).map(d=>({...d,lots:(d.lots||[]).map(l=>({...l}))}));
    items.forEach(it=>{
      const drug=drugs[it.drugIdx],lot=drug&&drug.lots[it.lotIdx];
      if(!drug||!lot||it.name!==drug.name||(it.expiry||'')!==(lot.expiry||''))throw _txErr('NOT_FOUND','ข้อมูลยาในกล่องมีการเปลี่ยนแปลง — กรุณาเลือกยาที่ใช้ใหม่อีกครั้ง');
      if(it.qty>(lot.qty||0))throw _txErr('INSUFFICIENT_QTY',`${drug.name}: จำนวนที่กรอก (${it.qty}) มากกว่าที่มีอยู่จริง (${lot.qty||0}) — ตรวจสอบแล้วลองใหม่`);
      lot.qty-=it.qty;
      // An emptied lot stays in the list: lots are addressed by position, and
      // removing one would shift the next ones under a colleague who is
      // logging on the same box right now. Stage 1 clears it.
      if(lot.qty===0)lot.depleted=true;
    });
    const ts=firebase.firestore.FieldValue.serverTimestamp();
    tx.set(drugsRef,{boxId,drugs,updatedAt:ts},{merge:true});
    // cycle = this opening of the box; a cancelled entry only gives its drug back
    // while the box is still in the same cycle (voidUsageTx)
    const cycle=boxData.openedAt?(boxData.cycle||''):row(op,0).id;
    const usedAt=recordedAt+' '+recordedTime;
    const box={..._nearOf(boxId,boxData.expiry,drugs),...(boxData.noUse?{noUse:null}:{}),...(boxData.openedAt?{usedAt}:{openedAt:recordedAt,openedTime:recordedTime,cycle,usedAt,lineOpen:_lineNew(cycle)})};
    tx.update(boxRef,box);
    items.forEach((it,i)=>tx.set(row(op,i),{boxId,dept:dept||boxData.dept||'',drugName:it.name,expiry:it.expiry||'',cycle,qty:it.qty,hn:hn||'',patientName:patientName||'',recordedAt,recordedTime,...(givenAt?{givenAt}:{}),...(by?{by}:{}),createdAt:ts}));
    return {drugs,openedNow:!boxData.openedAt,box:{...boxData,...box}};
  }),{sig:sig&&'use|'+sig,done:(tx,op)=>tx.get(row(op,0)).then(s=>s.exists)}).catch(err=>{if(!err.code)console.error('[Sync] logUsageListTx failed:',err.message);throw err;});
}
// Cancels one wrong usage entry. usage_log stays append-only: a counter-entry
// (negative qty, same date as the original so every period nets out) is added
// under a fixed id, which is also what stops a second cancel. The quantity goes
// back into the lot only while the box is still out in the same cycle and the
// lot is certain; otherwise restored=false and the caller says so.
function voidUsageTx(id,info){
  if(!db)return Promise.reject(new Error('no-db'));
  const rowRef=db.collection(C.usageLog).doc(id),voidRef=db.collection(C.usageLog).doc('void_'+id);
  return _runTx(null,(tx,op)=>Promise.all([tx.get(rowRef),tx.get(voidRef)]).then(([rs,vs])=>{
    const u=rs.exists?rs.data():null;
    if(!u||u.voidOf||!(u.qty>0))throw _txErr('NOT_FOUND','ไม่พบรายการนี้แล้ว — รีเฟรชหน้าแล้วลองใหม่');
    if(vs.exists)throw _txErr('ALREADY','รายการนี้ถูกยกเลิกไปแล้ว');
    const boxRef=db.collection(C.boxes).doc(u.boxId),drugsRef=db.collection(C.boxDrugs).doc(u.boxId);
    return Promise.all([tx.get(boxRef),tx.get(drugsRef)]).then(([bs,ds])=>{
      const b=bs.exists?bs.data():{},ts=firebase.firestore.FieldValue.serverTimestamp();
      let drugs=null;
      if(u.source!=='return'&&b.dispense&&!b.receiver&&b.openedAt&&(b.cycle||'')===(u.cycle||'')&&(u.cycle||u.recordedAt>=b.openedAt)&&u.dept===b.dept){
        const all=((ds.exists?ds.data().drugs:null)||[]).map(d=>({...d,lots:(d.lots||[]).map(l=>({...l}))}));
        const lots=all.filter(d=>d.name===u.drugName).flatMap(d=>d.lots).filter(l=>u.expiry===undefined||(l.expiry||'')===u.expiry);
        if(lots.length===1){lots[0].qty=(+lots[0].qty||0)+u.qty;delete lots[0].depleted;drugs=all;}
      }
      if(drugs)tx.set(drugsRef,{boxId:u.boxId,drugs,updatedAt:ts},{merge:true});
      // the ward's request about this entry is answered
      const box={...(drugs?_nearOf(u.boxId,b.expiry,drugs):{}),...(Array.isArray(b.fix)&&b.fix.some(x=>x&&x.id===id)?{fix:b.fix.filter(x=>x&&x.id!==id)}:{})};
      if(Object.keys(box).length)tx.update(boxRef,box);
      tx.set(voidRef,{boxId:u.boxId,dept:u.dept||'',drugName:u.drugName||'',qty:-u.qty,hn:u.hn||'',patientName:u.patientName||'',source:'void',voidSource:u.source||'',voidOf:id,cycle:u.cycle||'',by:info.by||'',reason:info.reason||'',voidedAt:info.date,voidedTime:info.time,restored:!!drugs,op,recordedAt:u.recordedAt,recordedTime:u.recordedTime||'',createdAt:ts});
      return {row:u,drugs,restored:!!drugs};
    });
  }),{done:(tx,op)=>tx.get(voidRef).then(s=>s.exists&&s.data().op===op),sig:'void|'+id}).catch(err=>{if(!err.code)console.error('[Sync] voidUsageTx failed:',err.message);throw err;});
}
// The ward asks the pharmacy to correct one of its own entries. It changes no
// quantity: only a pharmacist cancels an entry (voidUsageTx). box.fix holds the
// open requests of this opening, never an HN: {id, drug, qty, why, date, time, k: cycle}.
function askFixTx(boxId,dept,req){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId),voidRef=db.collection(C.usageLog).doc('void_'+req.id);
  return _runTx(ref,tx=>Promise.all([tx.get(ref),tx.get(voidRef)]).then(([s,v])=>{
    const b=s.exists?s.data():{},k=b.cycle||'';
    if(!(b.dispense&&!b.receiver)||(b.dept||'')!==dept)throw _txErr('NOT_OUT','กล่องนี้ไม่ได้อยู่ที่หน่วยงานนี้แล้ว — รีเฟรชหน้าแล้วลองใหม่');
    if(v.exists)throw _txErr('ALREADY','รายการนี้ห้องยายกเลิกให้แล้ว');
    const fix=(Array.isArray(b.fix)?b.fix:[]).filter(x=>x&&(x.k||'')===k),had=fix.find(x=>x.id===req.id&&!x.ok);
    if(had)return {fix,already:true};
    const next=[...fix.filter(x=>x.id!==req.id),{...req,k}];
    tx.update(ref,{fix:next});
    return {fix:next,already:false};
  }),{sig:'fix|'+req.id+'|'+req.why});
}
// The ward opened the box but gave no drug: box.noUse = {k: cycle, by, date, time}. Tied
// to this opening and wiped by the next usage entry. usedAt = what the screen knew, so an
// entry a colleague saved a moment ago is not contradicted.
function noUseTx(boxId,dept,info,usedAt){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    const b=s.exists?s.data():{};
    if(!(b.dispense&&!b.receiver)||(b.dept||'')!==dept||!b.openedAt)throw _txErr('NOT_OUT','กล่องนี้ไม่ได้อยู่ที่หน่วยงานนี้แล้ว — รีเฟรชหน้าแล้วลองใหม่');
    if((b.usedAt||'')!==(usedAt||''))throw _txErr('USED','มีคนบันทึกการใช้ยาของกล่องนี้แล้ว');
    if(b.noUse&&(b.noUse.k||'')===(b.cycle||''))return {noUse:b.noUse,already:true};
    const noUse={k:b.cycle||'',by:info.by||'',date:info.date,time:info.time};
    tx.update(ref,{noUse});
    return {noUse,already:false};
  }),{sig:'nouse|'+boxId+'|'+info.date});
}
// Pharmacy: the entry is right as it is. The ward sees the answer.
function keepFixTx(boxId,id,by){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    const fix=(s.exists&&Array.isArray(s.data().fix)?s.data().fix:[]).filter(Boolean),x=fix.find(y=>y.id===id);
    if(!x||x.ok)throw _txErr('ALREADY','มีคนจัดการคำขอนี้แล้ว');
    const next=fix.map(y=>y.id===id?{...y,ok:by||'-'}:y);
    tx.update(ref,{fix:next});
    return {fix:next};
  }),{sig:'keep|'+id});
}
// The ward's check of a box it is holding. Refused once the box has gone back
// or moved to another department.
// late = it waited for a signal: a newer result of a colleague stays (an old "normal" hid a
// problem reported meanwhile). Not for a direct one, phone clocks differ.
function logBoxCheckTx(boxId,dept,check,round,late){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    const b=s.exists?s.data():{};
    if(!(b.dispense&&!b.receiver)||(b.dept||'')!==dept)throw _txErr('NOT_OUT','กล่องนี้ไม่ได้อยู่ที่หน่วยงานนี้แล้ว — รีเฟรชหน้าแล้วลองใหม่');
    _checkRound(b,round);
    if(late&&b.check&&`${b.check.date} ${b.check.time}`>`${check.date} ${check.time}`)throw _txErr('NOT_OUT','มีผลตรวจที่ใหม่กว่าของกล่องนี้แล้ว ผลตรวจที่รอสัญญาณยังไม่ได้บันทึก กรุณาตรวจสอบอีกครั้ง');
    // the same problem reported again is not news: keep the pharmacy's
    // acknowledgement and tell the caller, so LINE is not sent twice
    const p=b.check,same=!!p&&p.ok===false&&check.ok===false&&p.date>=b.dispense&&(p.note||'')===(check.note||'')&&JSON.stringify([...(p.why||[])].sort())===JSON.stringify([...(check.why||[])].sort());
    const saved=same&&p.ack?{...check,ack:p.ack}:check;
    // the same problem again keeps the state of the message already sent for it
    const k=`${check.date}|${check.time}`,box={check:saved,...(check.ok===false?{lineBad:same&&b.lineBad?{...b.lineBad,k}:_lineNew(k)}:{})};
    tx.update(ref,box);
    return {check:saved,repeat:same,box:{...b,...box}};
  }),{sig:'chk|'+JSON.stringify([boxId,check])});
}
// Pharmacy side: "we have seen this problem". Refused if the ward has sent a
// newer result or the box moved on meanwhile; the first acknowledgement stays.
function ackBoxCheckTx(boxId,seen,ack){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxes).doc(boxId);
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    const b=s.exists?s.data():{},c=b.check;
    if(!(b.dispense&&!b.receiver)||!c||c.ok!==false||c.date!==seen.date||c.time!==seen.time)throw _txErr('CHECK_CHANGED','ผลตรวจของกล่องนี้เปลี่ยนไปแล้ว — ตรวจสอบสถานะล่าสุดอีกครั้ง');
    if(c.ack)return {ack:c.ack,already:true};
    tx.update(ref,{check:{...c,ack}});
    return {ack,already:false};
  }),{sig:'ack|'+[boxId,seen.date,seen.time,ack.by]});
}
// cycle: only this opening of the box. The ward's page passes it, so a phone never
// loads other wards' patients. No orderBy (that needs an index): sorted here.
// Starts again after an error, otherwise the list silently stops being live.
function listenUsageLog(boxId,cb,cycle=''){
  if(!db)return ()=>{};
  let unsub=null,timer=0,stopped=false,wait=3000;
  const go=()=>{
    if(stopped)return;
    let q=db.collection(C.usageLog).where('boxId','==',boxId);
    if(cycle)q=q.where('cycle','==',cycle);
    // second argument true = nothing stored here and no answer from the server yet,
    // which is not the same as "no usage" (metadata changes: told once it answers)
    unsub=q.onSnapshot({includeMetadataChanges:true},snap=>{
      wait=3000;
      const rows=[];snap.forEach(doc=>rows.push(_use(doc)));
      rows.sort((a,b)=>{const ka=(a.recordedAt||'')+' '+(a.recordedTime||''),kb=(b.recordedAt||'')+' '+(b.recordedTime||'');return kb<ka?-1:kb>ka?1:0;});
      cb(rows,snap.metadata.fromCache&&snap.empty);
    },err=>{console.warn('[Sync] UsageLog error:',err.message);if(!stopped){timer=setTimeout(go,wait);wait=Math.min(60000,wait*2);}});
  };
  go();
  return ()=>{stopped=true;clearTimeout(timer);if(unsub)unsub();};
}
// Admin-wide usage log report — every entry across every box, not scoped to
// one boxId like listenUsageLog. Same no-orderBy-avoid-composite-index
// reasoning; capped and sorted client-side, newest first.
function listenAllUsageLog(cb){
  if(!db)return ()=>{};
  let unsub=null,timer=0,stopped=false,wait=3000;
  const go=()=>{
    if(stopped)return;
    unsub=db.collection(C.usageLog).orderBy('recordedAt','desc').limit(1000).onSnapshot(snap=>{
      wait=3000;
      const rows=[];snap.forEach(doc=>rows.push(_use(doc)));
      rows.sort((a,b)=>{const ka=(a.recordedAt||'')+' '+(a.recordedTime||''),kb=(b.recordedAt||'')+' '+(b.recordedTime||'');return kb<ka?-1:kb>ka?1:0;});
      cb(rows);
    },err=>{console.warn('[Sync] AllUsageLog error:',err.message);if(!stopped){timer=setTimeout(go,wait);wait=Math.min(60000,wait*2);}});
  };
  go();
  return ()=>{stopped=true;clearTimeout(timer);if(unsub)unsub();};
}
// One-time (non-realtime) range query — the live listenAudit() listener is
// deliberately capped at the 500 most-recent docs to keep the real-time
// dashboard/history view light, but that means a fiscal-year or custom
// date-range filter reaching further back than that window would otherwise
// silently show (and CSV-export) INCOMPLETE results with no indication
// anything was cut off. Used specifically by exportCSV() so the compliance-
// critical export path is always guaranteed complete regardless of the live
// window's size, even though the on-screen live view still honors the cap.
//
// {source:'server'} on every .get() below (this one, fetchUsageLogRange,
// fetchKpiEvents, fetchKpiInvestigations, fetchBoxHistory) is deliberate and
// load-bearing, not cosmetic — the SDK's default .get() silently falls back
// to whatever's in the local IndexedDB cache when the server is unreachable
// (a network blip, a restrictive hospital firewall/proxy — see the anon-auth
// trust-model notes elsewhere in this app for why that's a real, expected
// risk here) and RESOLVES successfully with an empty snapshot rather than
// rejecting, if that cache happens to be empty (e.g. a browser profile that
// has never synced this collection before, or cleared storage). Confirmed
// directly against the real SDK: default .get() on an unreachable backend
// returned `{size:0, fromCache:true}` with no error at all, while
// .get({source:'server'}) on the same query correctly rejected with
// `unavailable`. Every one of these five functions feeds a completeness-
// critical admin view (KPI dashboard drill-down, CSV/PDF exports, box
// history) that CLAUDE.md already documents as "must never silently show
// incomplete data" — without forcing source:'server', a KPI card or export
// hitting this exact condition reads as "0 events / no data recorded",
// indistinguishable from genuinely-zero, instead of the actual truth ("the
// fetch never reached the server"). Forcing server-only trades silent wrong
// answers for a loud, retryable error — every caller's existing .catch()
// already surfaces one.
function fetchAuditRange(fromISO,toISO){
  if(!db)return Promise.reject(new Error('no-db'));
  let q=db.collection(C.audit);
  if(fromISO)q=q.where('date','>=',fromISO);
  if(toISO)q=q.where('date','<=',toISO);
  return q.get({source:'server'}).then(snap=>{
    const logs=[];
    snap.forEach(doc=>{const d=_row(doc.data());const cat=d.cat||(d.action==='จ่าย'?'dispense':d.action==='รับคืน'?'return':'other');logs.push({...d,cat});});
    logs.sort(_newestFirst);
    return logs;
  }).catch(err=>{console.warn('[Sync] fetchAuditRange failed:',err.message);throw err;});
}
// Same completeness fix as fetchAuditRange, for the admin-wide usage_log
// report/CSV export — listenAllUsageLog's live listener is capped at 1000
// most-recent docs, so a date-range filter (or an unbounded export once past
// the cap) could otherwise silently omit older drug-administration records
// (who gave what dose to which HN, when) with no indication anything was cut.
function fetchUsageLogRange(fromISO,toISO){
  if(!db)return Promise.reject(new Error('no-db'));
  let q=db.collection(C.usageLog);
  if(fromISO)q=q.where('recordedAt','>=',fromISO);
  if(toISO)q=q.where('recordedAt','<=',toISO);
  // source:'server' — see fetchAuditRange's comment above for why
  return q.get({source:'server'}).then(snap=>{
    const rows=[];snap.forEach(doc=>rows.push(_use(doc)));
    rows.sort((a,b)=>{const ka=(a.recordedAt||'')+' '+(a.recordedTime||''),kb=(b.recordedAt||'')+' '+(b.recordedTime||'');return kb<ka?-1:kb>ka?1:0;});
    return rows;
  }).catch(err=>{console.warn('[Sync] fetchUsageLogRange failed:',err.message);throw err;});
}
// The folder of finished sheets of one box (ids: its present and earlier names) with the
// usage rows they refer to. Newest first. Rejects when the server cannot be reached.
function fetchSheets(ids){
  if(!db)return Promise.reject(new Error('no-db'));
  const all=(name,f)=>Promise.all(ids.map(id=>db.collection(name).where('boxId','==',id).get({source:'server'}))).then(l=>l.flatMap(s=>s.docs.map(f)));
  return Promise.all([all(C.boxSheets,d=>({...d.data(),id:d.id})),all(C.usageLog,_use)]).then(([sheets,use])=>{
    const ms=x=>x.createdAt&&x.createdAt.toMillis?x.createdAt.toMillis():0;
    return{sheets:sheets.sort((a,b)=>ms(b)-ms(a)),use};
  });
}
// KPI instrumentation — append-only event log feeding the admin-only KPI
// dashboard. `entry.type` distinguishes what kind of event this is
// ('expiry_incident' from the daily check-expiry.js Action, 'reg_timing' from
// a completed Stage 1/2 registration, 'audit_write_failure' from a failed
// logAction/logBoxHist call). Fire-and-forget from every call site — a KPI
// write failing must never block or roll back the real action it's measuring.
// Resolves once Firebase Auth actually has a current user. firestore.rules
// gates every collection on isAuth(), and a write enqueued BEFORE the
// credential exists does not merely get delayed — verified empirically
// against the real production project: with signInAnonymously() started but
// not awaited, an otherwise-identical write sat in the local mutation queue
// and had STILL not reached the server 60s later, even though auth itself
// resolved within the same second; the identical write with auth awaited
// first landed in 960ms. In the browser, enablePersistence() means such a
// write survives in IndexedDB and may finally flush on some later visit —
// so it is not always lost outright, but it is unreliable, arbitrarily
// delayed, and gone for good if that visitor never returns or clears site
// data. Anything writing at page-boot (before a user action has given auth
// time to settle) must gate on this.
function whenAuthReady(){
  const auth=window.EB_Firebase&&window.EB_Firebase.auth;
  if(!auth)return Promise.reject(new Error('no-auth'));
  if(auth.currentUser)return Promise.resolve(auth.currentUser);
  return new Promise((resolve,reject)=>{
    const unsub=auth.onAuthStateChanged(u=>{if(u){unsub();resolve(u);}},err=>{unsub();reject(err);});
  });
}
function logKpiEvent(entry){
  if(!db)return Promise.reject(new Error('no-db'));
  return db.collection(C.kpiEvents).add({...entry,createdAt:firebase.firestore.FieldValue.serverTimestamp()}).catch(err=>{console.warn('[Sync] KPI event write failed:',err.message);throw err;});
}
// One-time range query against `date` (ISO, no composite index needed) —
// kept for CSV/PDF export and any one-off read; the live KPI dashboard
// itself now uses listenKpiEvents() below instead (see that function's own
// comment for why this changed from the original "fetch on demand" design).
function fetchKpiEvents(fromISO,toISO){
  if(!db)return Promise.reject(new Error('no-db'));
  let q=db.collection(C.kpiEvents);
  if(fromISO)q=q.where('date','>=',fromISO);
  if(toISO)q=q.where('date','<=',toISO);
  // source:'server' — see fetchAuditRange's comment above for why
  return q.get({source:'server'}).then(snap=>{
    const rows=[];snap.forEach(doc=>rows.push({id:doc.id,..._row(doc.data())}));
    return rows;
  }).catch(err=>{console.warn('[Sync] fetchKpiEvents failed:',err.message);throw err;});
}
// Real-time counterpart of fetchKpiEvents — the KPI dashboard now updates
// live the moment a new instrumentation event is recorded (had_check,
// stage2_wait, reg_timing, csv_export, qr_pageview, etc.) instead of only
// refreshing on manual "รีเฟรช" or a date-range change, per direct admin
// request ("นำมาเชื่อกับตัวชี้วัดอย่าง real time"). Kept as a genuine
// onSnapshot listener (not a one-time complete fetch, unlike audit_log's
// KPI usage) because kpi_events volume is far lower than audit_log — every
// write here is a deliberate, sparse instrumentation event, not a
// general-purpose log, so there's no equivalent 500-doc-cap concern.
// Callback receives (rows, null) on each snapshot, or (null, err) on a
// terminal listener error — caller decides how to surface that.
// Starts again after an error: until now the dashboard stopped being live until the
// user pressed refresh. cb(rows,null) after the restart also clears the error note.
function _again(label,q,cb){
  let unsub=null,timer=0,stopped=false,wait=3000;
  const go=()=>{
    if(stopped)return;
    unsub=q.onSnapshot(snap=>{
      wait=3000;
      const rows=[];snap.forEach(doc=>rows.push({id:doc.id,..._row(doc.data())}));
      cb(rows,null);
    },err=>{
      if(stopped)return;
      console.warn(`[Sync] ${label} error:`,err.message);cb(null,err);
      timer=setTimeout(()=>_signIn().then(go,()=>{if(!stopped)timer=setTimeout(go,15000);}),wait);wait=Math.min(60000,wait*2);
    });
  };
  go();
  return()=>{stopped=true;clearTimeout(timer);if(unsub)unsub();};
}
function listenKpiEvents(fromISO,toISO,cb){
  if(!db)return ()=>{};
  let q=db.collection(C.kpiEvents);
  if(fromISO)q=q.where('date','>=',fromISO);
  if(toISO)q=q.where('date','<=',toISO);
  return _again('KPI events',q,cb);
}
// Admin's manual log of audit-trail investigations (KPI 4.2 — a system
// cannot auto-detect whether an investigation was "successful", so this is a
// deliberately simple hand-entered record, append-only like the rest).
const _inv={};
function logKpiInvestigation(entry){
  if(!db)return Promise.reject(new Error('no-db'));
  // pressed again after "no answer": the same record, not a second one
  const k=JSON.stringify(entry),ref=_inv[k]||(_inv[k]=db.collection(C.kpiInvestigations).doc());
  // append-only: a repeat after a lost answer must not write the same record again
  return _plainTx(tx=>tx.get(ref).then(s=>{if(!s.exists)tx.set(ref,{...entry,createdAt:firebase.firestore.FieldValue.serverTimestamp()});})).then(()=>{delete _inv[k];}).catch(err=>{console.warn('[Sync] KPI investigation write failed:',err.message);throw err;});
}
function fetchKpiInvestigations(fromISO,toISO){
  if(!db)return Promise.reject(new Error('no-db'));
  let q=db.collection(C.kpiInvestigations);
  if(fromISO)q=q.where('date','>=',fromISO);
  if(toISO)q=q.where('date','<=',toISO);
  // source:'server' — see fetchAuditRange's comment above for why
  return q.get({source:'server'}).then(snap=>{
    const rows=[];snap.forEach(doc=>rows.push({id:doc.id,..._row(doc.data())}));
    return rows;
  }).catch(err=>{console.warn('[Sync] fetchKpiInvestigations failed:',err.message);throw err;});
}
// Real-time counterpart of fetchKpiInvestigations — see listenKpiEvents's
// comment above for why this collection gets a genuine live listener
// instead of the one-time-complete-fetch pattern audit_log uses.
function listenKpiInvestigations(fromISO,toISO,cb){
  if(!db)return ()=>{};
  let q=db.collection(C.kpiInvestigations);
  if(fromISO)q=q.where('date','>=',fromISO);
  if(toISO)q=q.where('date','<=',toISO);
  return _again('KPI investigations',q,cb);
}
// One-time (non-realtime) per-box fetch — the Detail screen's box-history
// panel reads from the live listenAudit() array (capped at 500 most-recent
// docs across the WHOLE audit_log), so once total audit_log docs exceed 500
// an older box's history entries can silently fall out of that window with
// no indication anything was cut off. Two equality filters (eb + cat) don't
// need a composite index, unlike an added orderBy would.
function fetchBoxHistory(boxId){
  if(!db)return Promise.resolve([]);
  // source:'server' — see fetchAuditRange's comment above for why. Still
  // resolves to [] on failure (not a throw) same as before — the Detail
  // screen's own fallback chain (state.boxHist → the live/capped audit
  // array) already handles that gracefully and no caller attaches a .catch.
  return db.collection(C.audit).where('eb','==',boxId).where('cat','==','boxhist').get({source:'server'})
    .then(snap=>{
      const rows=[];
      snap.forEach(doc=>{const d=_row(doc.data());rows.push({text:d.action||'',who:d.person||'—',stamp:`${d.date||''} · ${d.time||''}`,date:d.date||'',time:d.time||'',createdAt:d.createdAt});});
      rows.sort(_newestFirst);
      return rows;
    }).catch(err=>{console.warn('[Sync] fetchBoxHistory failed:',err.message);return [];});
}
// Closes the loop on a near-expiry/expired LINE alert: one doc per (box,
// drug, lot expiry) "incident" — the same triple findExpiringDrugs() (in
// notify.js) uses to build each alert row, so a lot's status naturally stays
// tied to the SAME doc across days as long as it's the same physical lot,
// and automatically starts a fresh doc if that lot is ever replaced (a
// different expiry date is a genuinely different incident, not a follow-up
// on the old one). Deliberately mutable ('none' -> 'acknowledged' ->
// 'resolved'), unlike audit_log/kpi_events — see firestore.rules' comment
// on this collection for why.
function _expiryActionId(boxId,drugName,expiry){
  // Firestore doc IDs can't contain '/'; drug names in this app never do,
  // but strip defensively rather than let a future drug name silently break
  // this key.
  const clean=s=>String(s||'').replace(/[\/\s]+/g,'_');
  return `${clean(boxId)}__${clean(drugName)}__${clean(expiry)}`;
}
// One step of an incident record (acknowledge / resolve), checked against the SERVER
// copy. Two people closing the same job used to overwrite each other's action and name
// and send the "done" LINE message twice. Resolves to {taken:record} when someone else
// has already done this step: nothing is written then, and the caller logs nothing.
// same(cur): false when the record belongs to an earlier opening of the box.
function _stepTx(ref,keys,patch,same,quiet){
  return _runTx(ref,tx=>tx.get(ref).then(s=>{
    const cur=s.exists&&same(s.data())?s.data():null,st=(cur&&cur.status)||'none',p={...patch};
    if(st==='resolved')return{taken:cur};
    if(st==='acknowledged'&&p.status==='acknowledged'&&!p.action){
      if(!p.readyAt||cur.readyAt)return{taken:cur};
      delete p.ackBy;delete p.ackAt;
    }
    if(cur&&cur.firstSeenAt)delete p.firstSeenAt;
    // blanks are there to wipe a record of an EARLIER opening, never the current one
    if(cur)['action','ackBy','ackAt','resolvedBy','resolvedAt','readyAt'].forEach(k=>{if(p[k]==='')delete p[k];});
    tx.set(ref,{...keys,...p,updatedAt:firebase.firestore.FieldValue.serverTimestamp()},{merge:true});
    return{};
  }),{quiet,sig:'step|'+ref.path+'|'+JSON.stringify({...patch,ackAt:0,readyAt:0,resolvedAt:0,firstSeenAt:0})});
}
function syncExpiryAction(boxId,drugName,expiry,patch){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.expiryActions).doc(_expiryActionId(boxId,drugName,expiry));
  return _stepTx(ref,{boxId,drugName,expiry},patch,()=>true).catch(err=>{console.error('[Sync] syncExpiryAction failed:',err.message);throw err;});
}
// Real-time listener over the WHOLE collection — deliberately unfiltered.
// Unlike kpi_events (one doc per instrumentation event, growing without
// bound) this collection has at most one doc per currently-or-previously
// flagged (box, drug, lot) triple, which for this app's fixed 10-box/10-drug
// catalog is a small, naturally self-limiting set — there is no unbounded-
// growth risk here to guard against with a date-range filter.
function listenExpiryActions(cb){
  if(!db)return ()=>{};
  return db.collection(C.expiryActions).onSnapshot(snap=>{
    const rows=[];snap.forEach(doc=>rows.push({id:doc.id,..._row(doc.data())}));
    cb(rows,null);
  },err=>{console.warn('[Sync] listenExpiryActions error:',err.message);cb(null,err);});
}
// box_open_actions: closes the loop on the real-time "box opened" LINE alert
// (usage-alert.yml, fired the moment a ward's first paperless usage-log
// entry lands on a dispensed box — see index.html's submitPubUsage()/
// _triggerUsageAlert()). One doc per (box, openedAt) opening event — openedAt
// is set once per dispense cycle (index.html's logUsageListTx result /
// box.openedAt) and cleared on the next register/return, so keying on it
// here means a NEW dispense-and-open cycle for the same box automatically
// starts a fresh, unacknowledged incident rather than reusing a stale one
// from a prior cycle. Same non-append-only "ticket" shape as
// expiry_actions, same rationale — see firestore.rules' comment on this
// collection.
function _boxOpenActionId(boxId,openedAt){
  const clean=s=>String(s||'').replace(/[\/\s]+/g,'_');
  return `${clean(boxId)}__${clean(openedAt)}`;
}
function syncBoxOpenAction(boxId,openedAt,patch,quiet){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.boxOpenActions).doc(_boxOpenActionId(boxId,openedAt));
  return _stepTx(ref,{boxId,openedAt},patch,a=>!a.cycle||!patch.cycle||a.cycle===patch.cycle,quiet).catch(err=>{console.error('[Sync] syncBoxOpenAction failed:',err.message);throw err;});
}
// Real-time listener over the WHOLE collection — same reasoning as
// listenExpiryActions: at most one doc per currently-or-previously-opened
// box, a small naturally self-limiting set for this app's fixed box count,
// so no date-range filter is needed here.
function listenBoxOpenActions(cb){
  if(!db)return ()=>{};
  return db.collection(C.boxOpenActions).onSnapshot(snap=>{
    const rows=[];snap.forEach(doc=>rows.push({id:doc.id,..._row(doc.data())}));
    cb(rows,null);
  },err=>{console.warn('[Sync] listenBoxOpenActions error:',err.message);cb(null,err);});
}
function getDeptPins(){
  if(!db)return Promise.reject(new Error('no-db'));
  return db.collection(C.appSettings).doc('dept_pins').get()
    .then(doc=>{
      // No signal and nothing stored on this phone: "does not exist" is not an answer.
      if(!doc.exists&&doc.metadata&&doc.metadata.fromCache)throw new Error('offline');
      return doc.exists?doc.data():{};
    })
    .catch(err=>{console.warn('[Sync] getDeptPins failed:',err.message);throw err;});
}
function syncDeptPins(pins){
  if(!db)return Promise.reject(new Error('no-db'));
  const ref=db.collection(C.appSettings).doc('dept_pins');
  return _plainTx(tx=>tx.get(ref).then(()=>{tx.set(ref,pins,{merge:true});}))
    .catch(err=>{console.error('[Sync] syncDeptPins failed:',err.message);throw err;});
}
// Every collection, straight from the server: {collection:{id:fields}}. Password
// hashes, PIN hashes and the GitHub token are left out.
function fetchBackup(){
  if(!db)return Promise.reject(new Error('no-db'));
  const plain=v=>v&&typeof v.toDate==='function'?v.toDate().toISOString():Array.isArray(v)?v.map(plain):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,plain(x)])):v;
  return Promise.all(Object.values(C).map(name=>db.collection(name).get({source:'server'}).then(snap=>{
    const rows={};
    snap.forEach(doc=>{
      if(name===C.appSettings&&doc.id==='dept_pins')return;
      const {password,githubPAT,...rest}=doc.data();
      rows[doc.id]=plain(rest);
    });
    return [name,rows];
  }))).then(Object.fromEntries);
}
window.EB_Sync={saving:()=>_open>0,sentAt:()=>_sentAt,roundOf:_roundOf,fetchBackup,startLoginBoxes,stopLoginBoxes,whenAuthReady,initUsersOnly,initFirebaseSync,startPublicSync,stopSync,stopAll,logAudit,syncBoxes,syncUsers,patchUser,deleteUser,guardedAdminChangeTx,boxTx,syncBoxDrugs,resetBoxesBatch,returnBoxAndDrugsTx,undoInfo,undoTx,saveEditDrugsTx,saveBoxStdTx,setBoxRetiredTx,renameBoxTx,lineTx,remindTx,openBoxTx,logUsageListTx,voidUsageTx,noUseTx,askFixTx,keepFixTx,logBoxCheckTx,ackBoxCheckTx,listenUsageLog,listenAllUsageLog,getDeptPins,syncDeptPins,fetchAuditRange,fetchUsageLogRange,fetchBoxHistory,fetchSheets,logKpiEvent,fetchKpiEvents,listenKpiEvents,logKpiInvestigation,fetchKpiInvestigations,listenKpiInvestigations,syncExpiryAction,listenExpiryActions,syncBoxOpenAction,listenBoxOpenActions};
})();
