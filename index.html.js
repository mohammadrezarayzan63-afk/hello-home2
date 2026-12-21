
(async function SmartHomeEspBridge(){
  // v6.36 visual reference is intentionally unchanged. ESP32 is the source of truth.
  // Firmware contract: GET state -> live status; GET config/state -> persisted configuration;
  // POST command -> {type,...payload}; POST config -> {key,value} or {key,deleted:true}.
  // Device API uses same-origin on the ESP page, mDNS on the home LAN, and HTTPS tunnel remotely.
  const DEFAULT_APP_ORIGIN='https://delta-smart-home-1.vercel.app';
  const ESP_API={state:'/api/v1/state',configState:'/api/v1/config/state',command:'/api/v1/command',config:'/api/v1/config',wifiScan:'/api/v1/wifi/scan',time:'/api/v1/time'};
  // Local-first API routing: Chrome 142+ can grant Local Network Access to this HTTPS origin.
  // ESP32 advertises delta-home.local through mDNS; the public HTTPS tunnel is the fallback.
  const LOCAL_API_BASE='http://delta-home.local';
  // Direct fallback for the ESP32 setup AP (SmartHome-Test / 192.168.4.1).
  const AP_API_BASE='http://192.168.4.1';
  let localApiBase='';
  try{localApiBase=(localStorage.getItem('deltaEspLocalBase')||'').trim().replace(/\/$/,'');}catch(e){}
  let espApiBase='';
  try{espApiBase=(localStorage.getItem('deltaEspApiBase')||'').trim().replace(/\/$/,'');}catch(e){}
  // Installer pairing data is carried in the URL fragment, never the HTTP query.
  // Fragments are not sent to Vercel/CDN access logs or in HTTP Referer headers.
  // Legacy v232 query links remain readable once for backward compatibility.
  try{
    const current=new URL(location.href);
    let pairing=current.searchParams.get('deltaDevice')||'',pairKey=current.searchParams.get('deltaKey')||'';
    let fragmentPair=false;
    if(!pairing&&(current.hash.startsWith('#app&')||current.hash.startsWith('#app?'))){
      const payload=current.hash.slice(5),params=new URLSearchParams(payload);
      pairing=params.get('deltaDevice')||'';pairKey=params.get('deltaKey')||'';fragmentPair=!!(pairing||pairKey);
    }
    if(pairing){
      const u=new URL(pairing);
      if(u.protocol==='https:'&&!u.username&&!u.password&&u.origin!==location.origin&&u.href.length<=220){
        espApiBase=u.origin+u.pathname.replace(/\/$/,'');
        localStorage.setItem('deltaEspApiBase',espApiBase);
        if(/^[0-9a-fA-F]{64}$/.test(pairKey))localStorage.setItem('deltaDevicePassword',pairKey);
      }
    }
    const hadLegacyQuery=current.searchParams.has('deltaDevice')||current.searchParams.has('deltaKey');
    if(hadLegacyQuery){current.searchParams.delete('deltaDevice');current.searchParams.delete('deltaKey');}
    if(fragmentPair)current.hash='#app';
    if(hadLegacyQuery||fragmentPair)history.replaceState(null,'',current.pathname+current.search+current.hash);
  }catch(e){}
  const isHostedHttpsOrigin=location.protocol==='https:'&&!['localhost','127.0.0.1'].includes(location.hostname);
  const isPrivateHost=h=>/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|169\.254\.)/.test(h)||h.endsWith('.local');
  const isDeviceOrigin=location.protocol==='http:'&&(isPrivateHost(location.hostname)||location.hostname==='localhost');
  // Probe the local device from the secure app origin before using any remote API route.
  // The browser may request Local Network Access permission on the first probe.

  // The hosted HTTPS page is permanent; only the API transport changes.
  // Give the browser time for its first Local Network Access permission prompt,
  // then use short probes so leaving home never stalls commands for several seconds.
  let localPermissionWarmup=true;
  try{localPermissionWarmup=localStorage.getItem('deltaLocalAccessPromptSeen')!=='1';}catch(e){}
  const LOCAL_PERMISSION_TIMEOUT=7000,LOCAL_FAST_TIMEOUT=1400,LOCAL_AP_TIMEOUT=1000;
  const espApiUrl=(base,path)=>base?base+path:path;
  const DEVICE_KEY=k=>/^(sh_light_\d+$|sh_light_schedules_\d+|sh_light_schedule_\d+|sh_light_timers|sh_cool_|sh_cool_schedules$|sh_cool_schedule$|sh_scenarios_v2|sh_wifi_settings|sh_auto_)/.test(k);
  const rawSet=Storage.prototype.setItem, rawGet=Storage.prototype.getItem, rawRemove=Storage.prototype.removeItem;
  let espConnected=false, syncingFromEsp=false, lastState=null,lastConfigSyncAt=0,configEpoch=0;
  // Per-device API key is stored in this browser after private pairing.
  let deviceApiPassword='';
  try{deviceApiPassword=localStorage.getItem('deltaDevicePassword')||sessionStorage.getItem('deltaDevicePassword')||'';}catch(e){}
  async function requestDeviceAt(base,isLocal,path,body,method,timeoutMs){
    const verb=method||(body!==undefined?'POST':'GET');
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),Math.max(500,Math.min(10000,Number(timeoutMs)||8000)));
    const opt={method:verb,cache:'no-store',credentials:'omit',mode:base?'cors':'same-origin',redirect:'error',referrerPolicy:'no-referrer',signal:controller.signal,headers:{'Accept':'application/json'}};
    if(isLocal)opt.targetAddressSpace='local';
    if(body!==undefined){const encoded=JSON.stringify(body);if(typeof encoded!=='string'||encoded.length>12000)throw new Error('Request body too large');opt.headers['Content-Type']='application/json';opt.body=encoded;}
    try{
      if(deviceApiPassword)opt.headers.Authorization='Basic '+btoa('delta:'+deviceApiPassword);
      const url=espApiUrl(base,path);let res=await fetch(url,opt);
      if(res.status===401){
        // A stale saved key can occur after installer rotates the per-device secret.
        // Clear it and ask once for the current installer/customer pairing key.
        deviceApiPassword='';try{sessionStorage.removeItem('deltaDevicePassword');localStorage.removeItem('deltaDevicePassword');}catch(e){}
        const entered=prompt('برای اتصال به خانه هوشمند دلتا، رمز اختصاصی دستگاه را وارد کنید:');if(entered===null){const err=new Error('ورود به دستگاه لغو شد');err.code='device_auth_cancelled';throw err;}deviceApiPassword=entered;try{localStorage.setItem('deltaDevicePassword',entered);sessionStorage.setItem('deltaDevicePassword',entered);}catch(e){}
        opt.headers.Authorization='Basic '+btoa('delta:'+deviceApiPassword);res=await fetch(url,opt);
        if(res.status===401){deviceApiPassword='';try{sessionStorage.removeItem('deltaDevicePassword');localStorage.removeItem('deltaDevicePassword');}catch(e){}const err=new Error('رمز اختصاصی دستگاه نادرست است');err.code='device_auth_failed';throw err;}
      }
      const type=(res.headers.get('content-type')||'').toLowerCase();if(!type.includes('application/json'))throw new Error('Invalid device response type');
      const data=await res.json();if(!data||typeof data!=='object'||Array.isArray(data))throw new Error('Invalid device response');
      if(!res.ok){const err=new Error('HTTP '+res.status);err.status=res.status;err.data=data;throw err;}return data;
    }finally{clearTimeout(timeout);}
  }
  async function espRequest(path,body,method,timeoutMs=8000,onTarget){
    if(typeof path!=='string'||!Object.values(ESP_API).includes(path))throw new Error('Blocked API path');
    const verb=method||(body!==undefined?'POST':'GET');if(!['GET','POST'].includes(verb)||(verb==='GET'&&body!==undefined))throw new Error('Blocked API method');
    const attempts=[];
    if(isDeviceOrigin){
      attempts.push({base:'',local:false,timeout:timeoutMs});
    }else if(isHostedHttpsOrigin){
      // Always test the local device BEFORE the HTTPS API endpoint. Do not gate
      // local discovery on whether a tunnel URL is already saved: the phone can
      // join the home Wi-Fi while this page remains open from mobile data.
      const addLocal=(base,timeout,cached=false)=>{
        if(base && !attempts.some(x=>x.base===base))attempts.push({base,local:true,timeout,cached});
      };
      const fast=Math.min(Number(timeoutMs)||8000,LOCAL_FAST_TIMEOUT);
      // Last known LAN address is usually the fastest route after the phone
      // automatically joins the router Wi-Fi. A stale address is discarded on failure.
      if(localApiBase && localApiBase!==LOCAL_API_BASE && localApiBase!==AP_API_BASE)
        addLocal(localApiBase,fast,true);
      // If the phone is already on the ESP setup AP, try its known address first.
      if(localApiBase===AP_API_BASE)addLocal(AP_API_BASE,Math.min(Number(timeoutMs)||8000,LOCAL_AP_TIMEOUT),true);
      // mDNS discovers a changed DHCP address without asking the user to enter it.
      // Keep a longer first request for the browser's HTTPS -> private-LAN permission prompt.
      const mdnsTimeout=localPermissionWarmup?LOCAL_PERMISSION_TIMEOUT:Math.min(Number(timeoutMs)||8000,LOCAL_FAST_TIMEOUT);
      addLocal(LOCAL_API_BASE,mdnsTimeout);
      // Direct setup-AP route remains available when the phone is connected to SmartHome-Test.
      addLocal(AP_API_BASE,Math.min(Number(timeoutMs)||8000,LOCAL_AP_TIMEOUT));
      // HTTPS remains the fixed application origin and is only the command/API fallback.
      if(espApiBase)attempts.push({base:espApiBase,local:false,timeout:timeoutMs});
    }else if(espApiBase){
      attempts.push({base:espApiBase,local:false,timeout:timeoutMs});
    }else{
      attempts.push({base:'',local:false,timeout:timeoutMs});
    }
    let lastError=null;
    for(const target of attempts){
      try{
        // Send the requested operation directly. Do not make writes depend on an unrelated state probe.
        // After an ambiguous POST failure, do not replay it on another route.
        let data;try{data=await requestDeviceAt(target.base,target.local,path,body,verb,target.timeout);}catch(e){
          // A network failure on a cached LAN route must not strand the app.
          // Before replaying a POST elsewhere, probe the same route with a GET:
          // if the device still answers, the POST may have reached it and replay
          // would be ambiguous; if the route itself is dead, fail over safely.
          // These POSTs are safe to retry across routes: time/config writes are
          // idempotent, and command writes carry a firmware-deduplicated request ID.
          // This is essential when a cached LAN address accepts GET but its POST
          // preflight/connection fails; the old probe logic incorrectly stopped here.
          const retrySafePost = path===ESP_API.time || path===ESP_API.config ||
            (path===ESP_API.command && typeof body?._rid==='string' && body._rid.length>=12);
          if(verb==='POST' && !retrySafePost){
            if(Number.isInteger(e?.status)){e.deltaWriteAttempted=true;throw e;}
            try{await requestDeviceAt(target.base,target.local,ESP_API.state,undefined,'GET',Math.min(1800,target.timeout));e.deltaWriteAttempted=true;}
            catch(probeError){if(Number.isInteger(probeError?.status)){e.deltaWriteAttempted=true;}}
          }
          throw e;
        }
        const discovered=String(data?.network?.tunnelUrl||'').trim();
        if(discovered){try{const u=new URL(discovered);if(u.protocol==='https:'&&u.origin!==location.origin){espApiBase=u.origin+u.pathname.replace(/\/$/,'');localStorage.setItem('deltaEspApiBase',espApiBase);}}catch(e){}}
        if(target.local){
          const ip=String(data?.network?.staIp||'').trim();
          const validLanIp=/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(ip);
          // On the ESP setup AP preserve 192.168.4.1. On the home LAN, learn
          // the current DHCP address from the ESP response even if the cached
          // IP (rather than mDNS) was the endpoint that answered.
          if(target.base!==AP_API_BASE && validLanIp)localApiBase='http://'+ip;
          else localApiBase=target.base;
          try{localStorage.setItem('deltaEspLocalBase',localApiBase);}catch(e){}
          localPermissionWarmup=false;try{localStorage.setItem('deltaLocalAccessPromptSeen','1');}catch(e){}
        }
        // Keep a multi-request operation on the same transport that started it.
        if(typeof onTarget==='function')onTarget({base:target.base,local:target.local});
        return data;
      }catch(e){lastError=e;if(target.base===LOCAL_API_BASE&&localPermissionWarmup){localPermissionWarmup=false;try{localStorage.setItem('deltaLocalAccessPromptSeen','1');}catch(_){}}if(e?.code==='device_auth_failed'||e?.code==='device_auth_cancelled')throw e;if(target.local){if(target.base&&target.base===localApiBase&&target.base!==AP_API_BASE){localApiBase='';try{localStorage.removeItem('deltaEspLocalBase');}catch(_){}}}if(e?.deltaWriteAttempted)throw e;}
    }
    throw lastError||new Error('دستگاه در شبکه محلی یا تونل در دسترس نیست');
  }
  const pendingConfig=new Map(),configChains=new Map(),configJobs=new Map(),PENDING_CONFIG_KEY='delta_pending_config_v1';
  try{
    const savedPending=JSON.parse(rawGet.call(localStorage,PENDING_CONFIG_KEY)||'{}');
    if(savedPending&&typeof savedPending==='object'&&!Array.isArray(savedPending)){
      for(const [k,p] of Object.entries(savedPending))if(DEVICE_KEY(k)&&p&&typeof p==='object'&&(p.deleted===true||typeof p.value==='string')&&(p.value===undefined||p.value.length<=12000))pendingConfig.set(k,p.deleted===true?{key:k,deleted:true}:{key:k,value:p.value});
    }
  }catch{}
  function persistPendingConfig(){
    try{const data={};for(const [k,p] of pendingConfig)data[k]=p;rawSet.call(localStorage,PENDING_CONFIG_KEY,JSON.stringify(data));}catch{}
  }
  const RECONCILE_CONFIG_KEYS=[...Array.from({length:6},(_,i)=>'sh_light_schedules_'+i),'sh_cool_schedules','sh_auto_cooling','sh_auto_rules','sh_scenarios_v2'];
  function setDeviceCache(storage){
    if(!storage||typeof storage!=='object'||Array.isArray(storage))return;
    syncingFromEsp=true;
    try{
      let count=0;
      for(const [k,v] of Object.entries(storage)){
        if(count>=100)break;
        if(DEVICE_KEY(k)&&!pendingConfig.has(k)){
          const value=typeof v==='string'?v:JSON.stringify(v);
          if(typeof value==='string'&&value.length<=12000){rawSet.call(localStorage,k,value);count++;}
        }
      }
      // The UI model is initialized before the asynchronous device response.
      // Updating localStorage alone leaves the displayed scenario list stale.
      if(!pendingConfig.has('sh_scenarios_v2') && Object.prototype.hasOwnProperty.call(storage,'sh_scenarios_v2')){
        try{
          const list=JSON.parse(storage.sh_scenarios_v2);
          if(Array.isArray(list) && typeof scenarios!=='undefined' && editingScenarioId===null && !document.getElementById('saveScenarioBtn')?.disabled){
            scenarios=list.filter(x=>x&&typeof x.id==='string').map(x=>({...x,enabled:x.enabled===true,lights:Array.from({length:6},(_,i)=>Array.isArray(x.lights)?(x.lights[i]||'keep'):'keep')}));
            if(typeof renderScenarioCards==='function')renderScenarioCards();
          }
        }catch(e){console.warn('Invalid device scenario list',e);}
      }
      // Explicit firmware tombstones identify keys intentionally deleted while
      // the phone was closed. Do not migrate those stale browser copies back.
      let deleted=[];try{const raw=storage.sh_deleted_keys;deleted=Array.isArray(raw)?raw:(typeof raw==='string'?JSON.parse(raw||'[]'):[]);}catch{deleted=[];}
      if(Array.isArray(deleted))for(const k of deleted)if(typeof k==='string'&&DEVICE_KEY(k)&&!Object.prototype.hasOwnProperty.call(storage,k)&&!pendingConfig.has(k))rawRemove.call(localStorage,k);
      // Reconcile authoritative automation keys removed on device after the
      // one-time legacy migration, while preserving edits queued in this session.
      if(rawGet.call(localStorage,'delta_v174_device_migration_done')==='1'){
        for(const k of RECONCILE_CONFIG_KEYS){
          if(!Object.prototype.hasOwnProperty.call(storage,k)&&!pendingConfig.has(k))rawRemove.call(localStorage,k);
        }
      }
    }finally{syncingFromEsp=false;}
  }
  const COMMAND_FIELDS={
    set_pump:['on'],
    apply_scenario:['id'],disable_scenario:['id'],
    set_light:['index','module','channel','on','name'],
    set_light_name:['index','name'],
    start_light_timer:['index','module','channel','durationSec'],
    cancel_light_timer:['index','module','channel'],
    set_cooling:['mode','manual'],
    start_cooling_timer:['durationSec','mode'],
    cancel_cooling_timer:[],
    start_cooling_repeat:['onDurationSec','offDurationSec','mode'],
    cancel_cooling_repeat:[],
    set_wifi:['mode','ssid','password'],set_api_password:['password'],wifi_setup_done:[],set_tunnel_token:['token'],set_tunnel_config:['token','url'],clear_tunnel_token:[]
  };
  function validCommandPayload(type,p){
    if(!Object.prototype.hasOwnProperty.call(COMMAND_FIELDS,type)||!p||typeof p!=='object'||Array.isArray(p))return false;
    const allowed=COMMAND_FIELDS[type];
    if(Object.keys(p).some(k=>!allowed.includes(k)))return false;
    if('index' in p&&(!Number.isInteger(p.index)||p.index<0||p.index>=6))return false;
    if(('module' in p)!==('channel' in p))return false;
    if('module' in p&&(!Number.isInteger(p.module)||p.module<1||p.module>5||!Number.isInteger(p.channel)||p.channel<1||p.channel>(p.module===1?2:1)||('index' in p&&p.index!==(p.module===1?(p.channel-1):p.module))))return false;
    if('on' in p&&typeof p.on!=='boolean')return false;
    if('manual' in p&&typeof p.manual!=='boolean')return false;
    if('mode' in p&&!((type==='set_wifi'&&['ap','home'].includes(p.mode))||(type!=='set_wifi'&&['off','slow','fast'].includes(p.mode))))return false;
    for(const k of ['durationSec','onDurationSec','offDurationSec'])if(k in p&&(!Number.isInteger(p[k])||p[k]<1||p[k]>86400))return false;
    if('name' in p&&(typeof p.name!=='string'||p.name.length>40||/[\r\n\0]/.test(p.name)))return false;
    if((type==='apply_scenario'||type==='disable_scenario')&&(typeof p.id!=='string'||!p.id.length||p.id.length>80))return false;
    if(type==='set_api_password'&&!/^[0-9a-fA-F]{64}$/.test(String(p.password||'')))return false;
    if((type==='set_tunnel_token'||type==='set_tunnel_config')&&(!/^[0-9a-fA-F]{48}$/.test(String(p.token||''))))return false;
    if(type==='set_tunnel_config'){try{const u=new URL(String(p.url||''));if(u.protocol!=='https:'||u.username||u.password||u.href.length>200)return false;}catch{return false;}}
    if(type==='set_wifi'){
      if(!['ap','home'].includes(p.mode))return false;
      if(typeof p.ssid!=='string'||p.ssid.length>32||/[\r\n\0]/.test(p.ssid))return false;
      if(typeof p.password!=='string'||p.password.length>63||/[\r\n\0]/.test(p.password))return false;
    }
    if((type==='apply_scenario'||type==='disable_scenario')&&Object.keys(p).length!==1)return false;
    if(type==='wifi_setup_done'&&Object.keys(p).length!==0)return false;if(type==='set_light'&&(!('index' in p)||!('on' in p)))return false;
    if(type==='set_light_name'&&(!('index' in p)||typeof p.name!=='string'||!p.name.trim()||p.name.trim().length>28))return false;
    if(type==='start_light_timer'&&(!('index' in p)||!('durationSec' in p)))return false;
    if(type==='start_cooling_timer'&&(!('durationSec' in p)))return false;
    if(type==='start_cooling_repeat'&&(!('onDurationSec' in p)||!('offDurationSec' in p)))return false;
    if(type==='set_cooling'&&(!('mode' in p)))return false;
    return true;
  }
  function localJson(key,fallback){try{const v=JSON.parse(rawGet.call(localStorage,key)||'null');return v===null?fallback:v;}catch{return fallback;}}
  function localWrite(key,value){try{rawSet.call(localStorage,key,JSON.stringify(value));return true;}catch{return false;}}
  function rebuildLocalScenarioOutputs(){
    const list=localJson('sh_scenarios_v2',[]),base=localJson('sh_local_scenario_baseline',null);
    if(!Array.isArray(list)||!base)return false;
    const active=list.filter(x=>x&&x.enabled===true);
    if(!active.length)return false;
    const nextLights=Array.from({length:6},(_,i)=>!!base.lights?.[i]);
    let nextCooling=['off','slow','fast'].includes(base.cooling)?base.cooling:'off';
    let nextPump=!!base.pump;
    active.forEach(scene=>{
      for(let i=0;i<6;i++){const v=scene.lights?.[i]||'keep';if(v==='on')nextLights[i]=true;else if(v==='off')nextLights[i]=false;}
      if(['off','slow','fast'].includes(scene.cooling)){nextCooling=scene.cooling;nextPump=scene.cooling!=='off';}
    });
    for(let i=0;i<6;i++){const item=localJson('sh_light_'+i,{});item.on=nextLights[i];rawSet.call(localStorage,'sh_light_'+i,JSON.stringify(item));if(typeof lights!=='undefined'&&lights[i])lights[i].on=nextLights[i];}
    rawSet.call(localStorage,'sh_cool_mode',nextCooling);rawSet.call(localStorage,'sh_pump_on',nextPump?'1':'0');
    if(typeof coolingMode!=='undefined')coolingMode=nextCooling;if(typeof pumpOn!=='undefined')pumpOn=nextPump;
    try{if(typeof renderLights==='function')renderLights();if(typeof renderPump==='function')renderPump();if(typeof renderHomeCooling==='function')renderHomeCooling();if(typeof renderHomeCoolingButtons==='function')renderHomeCoolingButtons();}catch{}
    return true;
  }
  function localOfflineCommand(type,p){
    // Phone-only mode updates the durable browser state. It never claims to switch
    // physical relays while the ESP32 is unreachable.
    if(type==='set_wifi'||type==='wifi_setup_done')return false;
    if(type==='set_pump'){const currentMode=rawGet.call(localStorage,'sh_cool_mode')||'off';if(typeof p.on!=='boolean'||(!p.on&&currentMode!=='off'))return false;}
    const savedScenes=localJson('sh_scenarios_v2',[]),scenarioOwns=Array.isArray(savedScenes)&&savedScenes.some(x=>x.enabled===true);
    if(type==='set_cooling'&&p.manual!==true&&(scenarioOwns||weeklyCoolRuntime===true||weeklyCoolManualOverride===true||!!rawGet.call(localStorage,'sh_cool_timer')||!!rawGet.call(localStorage,'sh_cool_repeat')))return false;
    if((type==='set_light'||(type==='set_cooling'&&p.manual===true)||type==='set_pump'||type==='start_light_timer'||type==='start_cooling_timer'||type==='start_cooling_repeat'||type==='cancel_cooling_repeat')&&scenarioOwns){savedScenes.forEach(x=>{if(x.enabled===true){x.enabled=false;delete x._restore;}});localWrite('sh_scenarios_v2',savedScenes);rawRemove.call(localStorage,'sh_local_scenario_baseline');}
    if(type==='set_light_name'){const key='sh_light_'+p.index,old=localJson(key,{});old.name=p.name.trim().slice(0,28);return localWrite(key,old);}
    if(type==='set_light'){
      const timers=localJson('sh_light_timers',{});delete timers[p.index];localWrite('sh_light_timers',timers);try{weeklyLampManualOverride[p.index]=true;}catch{}
      const key='sh_light_'+p.index,old=localJson(key,{});old.on=!!p.on;return localWrite(key,old);
    }
    if(type==='set_cooling'){
      if(p.manual){rawRemove.call(localStorage,'sh_cool_timer');rawRemove.call(localStorage,'sh_cool_repeat');rawRemove.call(localStorage,'sh_cool_schedules');rawRemove.call(localStorage,'sh_auto_cooling');try{weeklyCoolManualOverride=true;autoEnabled=false;activeAutoRuleId=null;if(typeof renderAuto==='function')renderAuto();}catch{}}
      const previousMode=rawGet.call(localStorage,'sh_cool_mode')||'off',previousPump=rawGet.call(localStorage,'sh_pump_on')==='1';
      rawSet.call(localStorage,'sh_cool_mode',p.mode);
      const nextPump=p.mode!=='off'?true:(previousMode!=='off'?false:previousPump);
      rawSet.call(localStorage,'sh_pump_on',nextPump?'1':'0');return true;
    }
    if(type==='set_pump'){
      const mode=rawGet.call(localStorage,'sh_cool_mode')||'off';if(typeof p.on!=='boolean'||(!p.on&&mode!=='off'))return false;
      rawRemove.call(localStorage,'sh_cool_timer');rawRemove.call(localStorage,'sh_cool_repeat');rawRemove.call(localStorage,'sh_cool_schedules');rawRemove.call(localStorage,'sh_auto_cooling');try{weeklyCoolManualOverride=true;autoEnabled=false;activeAutoRuleId=null;if(typeof renderAuto==='function')renderAuto();}catch{}
      rawSet.call(localStorage,'sh_pump_on',p.on?'1':'0');return true;
    }
    if(type==='apply_scenario'||type==='disable_scenario'){
      const list=localJson('sh_scenarios_v2',[]);if(!Array.isArray(list))return false;
      const scene=list.find(x=>String(x.id)===String(p.id));if(!scene)return false;
      let baseline=localJson('sh_local_scenario_baseline',null);
      if(type==='apply_scenario'){
        if(scene.enabled===true)return true;
        if(!baseline){baseline={lights:Array.from({length:6},(_,i)=>!!localJson('sh_light_'+i,{}).on),cooling:rawGet.call(localStorage,'sh_cool_mode')||'off',pump:rawGet.call(localStorage,'sh_pump_on')==='1'};if(!localWrite('sh_local_scenario_baseline',baseline))return false;}
        scene.enabled=true;scene._restore={version:6};
      }else{
        // Idempotent release: a stale phone-side enabled flag must never make
        // an already-disabled device scenario impossible to clear.
        if(scene.enabled!==true){scene.enabled=false;delete scene._restore;localWrite('sh_scenarios_v2',list);return true;}
        scene.enabled=false;delete scene._restore;
      }
      // Deterministic composition: baseline + every remaining enabled scene in list order.
      const active=list.filter(x=>x&&x.enabled===true);
      const base=localJson('sh_local_scenario_baseline',null);
      if(active.length&&base){for(let i=0;i<6;i++){const old=localJson('sh_light_'+i,{});old.on=!!base.lights?.[i];localWrite('sh_light_'+i,old);}rawSet.call(localStorage,'sh_cool_mode',base.cooling||'off');rawSet.call(localStorage,'sh_pump_on',base.pump?'1':'0');
        active.forEach(x=>{for(let i=0;i<6;i++){const v=x.lights?.[i]||'keep';if(v==='on'||v==='off'){const old=localJson('sh_light_'+i,{});old.on=v==='on';localWrite('sh_light_'+i,old);}}if(['off','slow','fast'].includes(x.cooling)){rawSet.call(localStorage,'sh_cool_mode',x.cooling);rawSet.call(localStorage,'sh_pump_on',x.cooling==='off'?'0':'1');}});
      }else if(!active.length){
        if(base){base.lights.forEach((on,i)=>{const old=localJson('sh_light_'+i,{});old.on=!!on;localWrite('sh_light_'+i,old);});rawSet.call(localStorage,'sh_cool_mode',base.cooling||'off');rawSet.call(localStorage,'sh_pump_on',base.pump?'1':'0');}
        rawRemove.call(localStorage,'sh_local_scenario_baseline');
      }
      if(!localWrite('sh_scenarios_v2',list))return false;
      // Do not discard timers or automation settings when a scenario is run.
      return true;
    }
    // Timers are scheduled by the phone UI while it is running; their deadlines
    // are stored locally so they resume and catch up when the page is reopened.
    if(type==='start_light_timer'){
      const key='sh_light_'+p.index,old=localJson(key,{});old.on=true;localWrite(key,old);
      try{weeklyLampManualOverride[p.index]=true;}catch{}
      return true;
    }
    if(type==='start_cooling_timer'||type==='start_cooling_repeat'||type==='cancel_cooling_repeat'){
      rawRemove.call(localStorage,'sh_cool_timer');rawRemove.call(localStorage,'sh_cool_repeat');rawRemove.call(localStorage,'sh_cool_schedules');rawRemove.call(localStorage,'sh_auto_cooling');
      try{weeklyCoolManualOverride=true;autoEnabled=false;activeAutoRuleId=null;if(typeof renderAuto==='function')renderAuto();}catch{}
      return true;
    }
    if(['cancel_light_timer','cancel_cooling_timer'].includes(type))return true;
    return false;
  }
  function mirrorManualCommandLocally(type,p){
    // Scenario activation only takes temporary ownership of outputs. Keep
    // countdowns, weekly calendars and temperature automation in browser storage.
    if(type==='set_light_name'){const key='sh_light_'+p.index,old=localJson(key,{});old.name=p.name.trim().slice(0,28);localWrite(key,old);}
    if(type==='set_light'){
      const timers=localJson('sh_light_timers',{});delete timers[p.index];localWrite('sh_light_timers',timers);try{weeklyLampManualOverride[p.index]=true;}catch{}
      const key='sh_light_'+p.index,old=localJson(key,{});old.on=!!p.on;localWrite(key,old);
    }
    const manualCoolOwnership=(type==='set_cooling'&&p.manual===true)||type==='set_pump'||type==='start_cooling_timer'||type==='start_cooling_repeat'||type==='cancel_cooling_repeat';
    if(manualCoolOwnership){
      rawRemove.call(localStorage,'sh_cool_timer');rawRemove.call(localStorage,'sh_cool_repeat');rawRemove.call(localStorage,'sh_cool_schedules');rawRemove.call(localStorage,'sh_auto_cooling');
      try{weeklyCoolManualOverride=true;autoEnabled=false;activeAutoRuleId=null;if(typeof renderAuto==='function')renderAuto();}catch{}
    }
    if(type==='set_cooling'&&p.manual===true){rawSet.call(localStorage,'sh_cool_mode',p.mode);rawSet.call(localStorage,'sh_pump_on',p.mode==='off'?'0':'1');}
    if(type==='set_pump')rawSet.call(localStorage,'sh_pump_on',p.on?'1':'0');
    if(type==='start_light_timer'){
      
      try{weeklyLampManualOverride[p.index]=true;}catch{}
    }
    const releasesScenario=type==='set_light'||manualCoolOwnership||type==='start_light_timer';
    if(releasesScenario){
      const active=localJson('sh_scenarios_v2',[]);
      if(Array.isArray(active)&&active.some(x=>x.enabled===true)){
        active.forEach(x=>{x.enabled=false;delete x._restore;});localWrite('sh_scenarios_v2',active);rawRemove.call(localStorage,'sh_local_scenario_baseline');
        if(typeof scenarios!=='undefined'&&Array.isArray(scenarios)){scenarios=active;try{renderScenarioCards();}catch{}}
      }
    }
  }
  const recentCommandKeys=new Map();
  const commandQueue=[];let commandQueueBusy=false,commandSequence=0;
  function commandPriority(type,payload){
    if(type==='set_light'||(type==='set_cooling'&&payload.manual===true)||type==='set_pump'||type==='start_light_timer'||type==='start_cooling_timer'||type==='start_cooling_repeat'||type==='cancel_cooling_repeat'||type==='apply_scenario'||type==='disable_scenario')return 100;
    return 10;
  }
  // Single dependency registry: whenever a command gains a config side effect,
  // its pending-write conflicts are declared here rather than scattered in ifs.
  const COMMAND_CONFIG_DEPENDENCIES=Object.freeze({
    set_light:p=>[`sh_light_schedules_${p.index}`,'sh_scenarios_v2'],
    start_light_timer:p=>[`sh_light_schedules_${p.index}`,'sh_scenarios_v2'],
    set_light_name:p=>[`sh_light_${p.index}`],
    set_cooling:p=>p.manual===true?['sh_cool_schedules','sh_auto_cooling','sh_scenarios_v2']:[],
    set_pump:()=>['sh_cool_schedules','sh_auto_cooling','sh_scenarios_v2'],
    start_cooling_timer:()=>['sh_cool_schedules','sh_auto_cooling','sh_scenarios_v2'],
    start_cooling_repeat:()=>['sh_cool_schedules','sh_auto_cooling','sh_scenarios_v2'],
    cancel_cooling_repeat:()=>['sh_cool_schedules','sh_auto_cooling','sh_scenarios_v2'],
    apply_scenario:()=>['sh_scenarios_v2'],
    disable_scenario:()=>['sh_scenarios_v2']
  });
  function commandConfigConflicts(type,payload){
    const resolve=COMMAND_CONFIG_DEPENDENCIES[type];
    return typeof resolve==='function'?resolve(payload||{}):[];
  }
  function isManualOverrideCommand(type,payload){
    return type==='set_light'||(type==='set_cooling'&&payload?.manual===true)||
      type==='set_pump'||type==='start_light_timer'||type==='start_cooling_timer'||
      type==='start_cooling_repeat'||type==='cancel_cooling_repeat';
  }
  function clearSupersededPendingConfig(type,payload){
    // A direct user command is newer than queued schedule/automation edits.
    // Once the device confirms the command, do not replay stale config writes.
    const keys=commandConfigConflicts(type,payload);
    let changed=false;
    for(const key of keys)if(pendingConfig.delete(key))changed=true;
    if(changed)persistPendingConfig();
  }
  // Diagnostic codes are displayed independently of page-specific status text.
  function deltaDiag(code, detail=''){
    let el=document.getElementById('deltaDiagnostic');
    if(!el){el=document.createElement('div');el.id='deltaDiagnostic';el.style.cssText='position:fixed;bottom:12px;left:8px;right:8px;z-index:2147483647;background:#251b0c;color:#fff1cb;border:2px solid #e9ac42;border-radius:12px;padding:12px;font: bold 15px Tahoma,sans-serif;direction:rtl;box-shadow:0 4px 18px #0008';document.body.appendChild(el);}
    el.textContent='کد بررسی: '+code+(detail?' | '+detail:'');
  }
  function diagType(type){return type==='start_light_timer'?'T':(type==='apply_scenario'||type==='disable_scenario'?'S':'');}
  function drainCommandQueue(){
    if(commandQueueBusy||!commandQueue.length)return;
    commandQueue.sort((a,b)=>b.priority-a.priority||a.sequence-b.sequence);
    const item=commandQueue.shift();commandQueueBusy=true;
    const diag=diagType(item.type);let stage=1;
    (async()=>{
      const conflictKeys=commandConfigConflicts(item.type,item.payload).filter(k=>pendingConfig.has(k));
      const waits=conflictKeys.map(k=>mirrorConfig(k,pendingConfig.get(k)));
      if(waits.length){
        const results=await Promise.all(waits);
        // A manual command owns the output and supersedes a queued schedule or
        // automation edit. A failed metadata write must not block a real relay
        // command; the firmware removes the competing automation atomically.
        const unresolved=results.some(ok=>ok!==true)||conflictKeys.some(k=>pendingConfig.has(k));
        if(unresolved&&diag)deltaDiag(diag+'101','تأیید تنظیمات متداخل');
        if(unresolved&&!isManualOverrideCommand(item.type,item.payload)&&item.type!=='set_light_name'){
          showEspError('ذخیره تنظیمات متداخل روی دستگاه تأیید نشد؛ فرمان اجرا نشد.','Conflicting settings were not confirmed on the device; command was not sent.');
          return false;
        }
      }
      if(!espConnected){if(diag)deltaDiag(diag+'102','ارتباط دستگاه');window.deltaLastDeviceError='device_offline';showEspError('ارتباط با دستگاه برقرار نیست؛ فرمان ارسال نشد.','Device is offline; command not sent.');return false;}
      try{
        if(item.type==='start_light_timer'||item.type==='start_cooling_timer'||item.type==='start_cooling_repeat'){
          stage=3;const clock=await espRequest(ESP_API.time,{epoch:Math.floor(Date.now()/1000),offsetMinutes:-new Date().getTimezoneOffset()},'POST',3500);
          if(!clock?.ok)throw new Error('device_clock_sync_failed');
          rawSet.call(localStorage,'sh_device_time_sync',String(Date.now()));
        }
        stage=4;const requestId='dlt-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12);
        configEpoch++;
        let result;try{result=await espRequest(ESP_API.command,{type:item.type,...item.payload,_rid:requestId});}finally{configEpoch++;}
        if(result.ok===false||result.success===false||result.error){if(diag)deltaDiag(result.error||diag+'104','پاسخ دستگاه');window.deltaLastDeviceError=result.error||'command_rejected';showEspError('دستگاه فرمان را نپذیرفت.','Device rejected the command.');return false;}
        if(isManualOverrideCommand(item.type,item.payload)||item.type==='set_light_name')clearSupersededPendingConfig(item.type,item.payload);
        if(item.type==='set_light'||item.type==='set_light_name'||(item.type==='set_cooling'&&item.payload.manual===true)||item.type==='set_pump'||item.type==='start_light_timer'||item.type==='start_cooling_timer'||item.type==='start_cooling_repeat'||item.type==='cancel_cooling_repeat'||item.type==='apply_scenario')mirrorManualCommandLocally(item.type,item.payload);
        return true;
      }catch(e){
        if(diag)deltaDiag(e?.data?.error||diag+'10'+stage,'مرحله فرمان');
        if(!Number.isInteger(e?.status)){espConnected=false;const localOk=localOfflineCommand(item.type,item.payload);if(localOk){showEspError('ارتباط دستگاه قطع شد؛ تغییر فقط در حافظه محلی گوشی ذخیره شد و رله فیزیکی تأیید نشده است.','Device connection lost; saved locally only. Physical relay state is unconfirmed.');return false;}}
        window.deltaLastDeviceError=e?.data?.error||e?.message||'command_failed';showEspError(e?.status===409?'این فرمان با مالکیت سناریو یا برنامه فعال تداخل دارد.':(e?.status===507?'ذخیره‌سازی دستگاه برای اجرای فرمان کافی نیست.':`فرمان رد شد (HTTP ${e?.status||'نامشخص'}).`),'Command rejected or failed.');return false;
      }
    })().then(item.resolve).catch(()=>item.resolve(false)).finally(()=>{commandQueueBusy=false;drainCommandQueue();});
  }
  async function sendCommand(type,payload={}){
    window.deltaLastDeviceError='';
    if(!validCommandPayload(type,payload)){if(diagType(type))deltaDiag(diagType(type)+'100','اعتبار فرمان');window.deltaLastDeviceError='invalid_command';showEspError('فرمان نامعتبر مسدود شد.','Invalid command blocked.');return false;}
    if(!espConnected){await window.SmartHomeESP.refresh();if(!espConnected){if(diagType(type))deltaDiag(diagType(type)+'102','ارتباط دستگاه');showEspError('ارتباط با دستگاه برقرار نیست؛ فرمان اجرا نشد.','Device offline; command not sent.');return false;}}
    const signature=type+':'+JSON.stringify(payload),now=Date.now(),last=recentCommandKeys.get(signature)||0;
    // Only suppress an almost-simultaneous duplicate tap; never drop a later
    // deliberate command merely because the previous one was sent recently.
    if(now-last<80&&type!=='set_light_name'){window.deltaLastDeviceError='duplicate_command';return false;}
    recentCommandKeys.set(signature,now);
    if(recentCommandKeys.size>40){for(const [k,t] of recentCommandKeys)if(now-t>5000)recentCommandKeys.delete(k);}
    return new Promise(resolve=>{commandQueue.push({type,payload,priority:commandPriority(type,payload),sequence:commandSequence++,resolve});drainCommandQueue();});
  }
  function showEspError(fa,en){
    const msg=(localStorage.getItem('sh_language')||'fa')==='en'?en:fa;
    const target=document.getElementById('deviceCommandError')||document.getElementById('lightTimerStatus');
    if(target)target.textContent=msg;
  }
  function updateNetworkStatus(st){
    const el=document.getElementById('wifiNetworkStatus');
    if(!el||!st||!st.network)return;
    const n=st.network;
    const tunnelBox=document.getElementById('tunnelAddressStatus');if(tunnelBox)tunnelBox.textContent='آدرس محلی: '+(n.localHost||'delta-home.local')+' · IP خانه: '+(n.staIp||'هنوز دریافت نشده')+' · تونل: '+(n.tunnelOnline?(n.tunnelUrl||'آنلاین'):(n.tunnelConfigured?'در حال اتصال':'توکن ثبت نشده'));const tunnelUrlField=document.getElementById('tunnelUrlInput');if(tunnelUrlField&&!tunnelUrlField.value){const savedEndpoint=n.tunnelConfiguredUrl||n.tunnelUrl||'';if(savedEndpoint)tunnelUrlField.value=savedEndpoint;}
    const ap=n.apIp?` | شبکه دستگاه: ${n.apSsid||'SmartHome-Test'} — ${n.apIp}`:'';
    const sta=n.staConnected&&n.staIp?` | وای‌فای خانه: متصل — ${n.staSsid||''} — ${n.staIp}`:(n.mode==='home'?' | وای‌فای خانه: در انتظار اتصال؛ شبکه دستگاه همچنان فعال است':'');
    const statusData=st?.status||{};
    const clockState=statusData.timeValid?'ساعت دستگاه همگام است':'ساعت دستگاه منتظر دریافت زمان از گوشی است';
    const storageState=statusData.storageReady===false?'هشدار: حافظه دستگاه آماده نیست':'حافظه دستگاه آماده است';
    el.textContent=`وضعیت ارتباط: ${n.staConnected?'متصل به وای‌فای خانه و شبکه دستگاه':'شبکه داخلی دستگاه فعال'}${ap}${sta} | ${clockState} | ${storageState}`;
    // Show the newly assigned home-router IP as a direct, tappable address.
    // The AP remains enabled, so this status can continue updating while the
    // phone is still connected to the device's setup network.
    const select=document.getElementById('wifiMode');
    if(select&&['ap','home'].includes(n.mode)&&select.dataset.userTouched!=='1'){
      select.value=n.mode;
      const fields=document.getElementById('wifiFields');
      if(fields)fields.style.display=n.mode==='home'?'block':'none';
    }
    const name=document.getElementById('wifiName');
    if(name&&n.staSsid&&!name.value)name.value=n.staSsid;
  }
  // Fast first paint: fetch only the live device state before wiring the UI.
  // Config and time synchronization run in the background after the bridge exists;
  // a slow route must never hold all button handlers hostage during page startup.
  let initial={};
  try{
    initial=await espRequest(ESP_API.state,undefined,'GET',1800);
    espConnected=true; lastState=initial;
    updateNetworkStatus(initial);
    if(initial.status){
      const st=initial.status;
      if(Array.isArray(st.lights))st.lights.forEach((l,i)=>{if(i<6)rawSet.call(localStorage,'sh_light_'+i,JSON.stringify(l));});
      if(st.coolingMode)rawSet.call(localStorage,'sh_cool_mode',st.coolingMode);
      if(st.temperatureValid===true&&st.ambientTemp!==null&&st.ambientTemp!==undefined&&Number.isFinite(Number(st.ambientTemp))){rawSet.call(localStorage,'sh_ambient_temp',String(st.ambientTemp));rawSet.call(localStorage,'sh_ambient_temp_at',String(Date.now()));}
      else{rawRemove.call(localStorage,'sh_ambient_temp');rawRemove.call(localStorage,'sh_ambient_temp_at');}
    }
  }catch(e){
    // Keep the browser's durable copy when the ESP32 is offline or its API is not
    // available. Deleting these keys here erased custom scenarios on refresh.
    espConnected=false;
  }
  // Configuration writes are queued per key. The browser copy is committed first;
  // ESP32 synchronization is retried/awaitable instead of being fire-and-forget.
  function mirrorConfig(key,payload){
    if(/^sh_light_[0-5]$/.test(key)){pendingConfig.delete(key);persistPendingConfig();return Promise.resolve(true);}
    const existing=configJobs.get(key);
    if(existing&&existing.payload===payload)return existing.job;
    pendingConfig.set(key,payload);persistPendingConfig();
    if(!espConnected)return Promise.resolve(false);
    const previous=configChains.get(key)||Promise.resolve(true);
    const job=previous.catch(()=>false).then(async()=>{
      if(!espConnected)return false;
      const current=pendingConfig.get(key);if(!current)return true;
      window.deltaLastDeviceError="";
      configEpoch++;
      try{await espRequest(ESP_API.config,current);}finally{configEpoch++;}
      if(pendingConfig.get(key)===current){pendingConfig.delete(key);persistPendingConfig();}
      return true;
    }).catch(e=>{if(!Number.isInteger(e?.status))espConnected=false;window.deltaLastDeviceError=e?.data?.error||e?.message||'config_failed';showEspError('خطای ذخیره دستگاه: '+window.deltaLastDeviceError,'Device save error: '+window.deltaLastDeviceError);return false;});
    configChains.set(key,job);configJobs.set(key,{payload,job});
    job.finally(()=>{if(configJobs.get(key)?.job===job)configJobs.delete(key);});return job;
  }
  Storage.prototype.setItem=function(key,value){rawSet.call(this,key,value);if(!syncingFromEsp&&this===localStorage&&DEVICE_KEY(String(key)))mirrorConfig(String(key),{key:String(key),value:String(value)});};
  Storage.prototype.removeItem=function(key){rawRemove.call(this,key);if(!syncingFromEsp&&this===localStorage&&DEVICE_KEY(String(key)))mirrorConfig(String(key),{key:String(key),deleted:true});};
  // Configuration sync and legacy migration are deliberately non-blocking.
  // Never postpone page controls while storage synchronization is in progress.
  // Export a small API for existing UI handlers.
  window.SmartHomeESP={setApiBase:url=>{const u=new URL(String(url));if(u.protocol!=='https:'||u.origin===location.origin)throw new Error('HTTPS tunnel URL required');espApiBase=u.origin+u.pathname.replace(/\/$/,'');localStorage.setItem('deltaEspApiBase',espApiBase);location.reload();},setLocalBase:url=>{const u=new URL(String(url).includes('://')?String(url):'http://'+String(url));if(u.protocol!=='http:'||!isPrivateHost(u.hostname)||u.username||u.password)throw new Error('Private LAN address required');localApiBase=u.origin;localStorage.setItem('deltaEspLocalBase',localApiBase);location.reload();},clearApiBase:()=>{localStorage.removeItem('deltaEspApiBase');location.reload();},connectLocal:async()=>{const st=await espRequest(ESP_API.state,undefined,'GET',5000);espConnected=true;lastState=st;updateNetworkStatus(st);return st;},setTunnelToken:token=>{if(!/^[0-9a-fA-F]{48}$/.test(String(token)))throw new Error('توکن باید دقیقاً ۴۸ رقم یا حرف هگز باشد');return sendCommand('set_tunnel_token',{token:String(token)});},setTunnelConfig:async(token,url)=>{if(!/^[0-9a-fA-F]{48}$/.test(String(token)))throw new Error('توکن باید دقیقاً ۴۸ رقم یا حرف هگز باشد');const u=new URL(String(url));if(u.protocol!=='https:'||u.username||u.password||u.href.length>200)throw new Error('آدرس HTTPS تونل معتبر نیست');const base=u.origin+u.pathname.replace(/\/$/,'');const ok=await sendCommand('set_tunnel_config',{token:String(token),url:base});if(ok){espApiBase=base;localStorage.setItem('deltaEspApiBase',base);}return ok;},testTunnel:async()=>{if(!espApiBase)throw new Error('آدرس تونل هنوز از میکرو دریافت نشده است');return requestDeviceAt(espApiBase,false,ESP_API.state,undefined,'GET',8000);},request:espRequest,command:sendCommand,cacheLocal:(key,value)=>rawSet.call(localStorage,key,value),scanWifi:async()=>{const deadline=Date.now()+45000;let lastError=null,scanTarget=null;while(Date.now()<deadline){try{let data;if(scanTarget){data=await requestDeviceAt(scanTarget.base,scanTarget.local,ESP_API.wifiScan,undefined,'GET',10000);}else{data=await espRequest(ESP_API.wifiScan,undefined,'GET',10000,target=>{scanTarget=target;});}if(data&&data.scanning===false)return Array.isArray(data.networks)?data.networks:[];if(data?.error){lastError=new Error(String(data.error));if(data.error!=='wifi_scan_busy')throw lastError;}}catch(e){lastError=e;if(Number.isInteger(e?.status)&&e.status>=400&&e.status<500&&e.status!==408&&e.status!==429)throw e;}await new Promise(resolve=>setTimeout(resolve,650));}const err=new Error(lastError?.message||'wifi_scan_timeout');err.code=lastError?.code||'wifi_scan_timeout';throw err;},syncTime:async()=>espRequest(ESP_API.time,{epoch:Math.floor(Date.now()/1000),offsetMinutes:-new Date().getTimezoneOffset()}),isConnected:()=>espConnected,getState:()=>lastState,
    getConfig:async()=>{const epoch=configEpoch;const cfg=await espRequest(ESP_API.configState,undefined,'GET',5000);if(epoch===configEpoch){setDeviceCache(cfg.storage||{});lastConfigSyncAt=Date.now();}return cfg.storage||{};},
    saveScenarioConfig:async value=>{if(!espConnected)return false;return mirrorConfig('sh_scenarios_v2',{key:'sh_scenarios_v2',value:String(value)});},
    discardFailedScenarioSave:value=>{const p=pendingConfig.get('sh_scenarios_v2');if(p&&p.value===value){pendingConfig.delete('sh_scenarios_v2');persistPendingConfig();}},
    flushConfig:async key=>{const k=String(key);if(!espConnected)return false;if(pendingConfig.has(k))return mirrorConfig(k,pendingConfig.get(k));return true;},
    pollState:async()=>{try{const st=await espRequest(ESP_API.state,undefined,'GET',3000);espConnected=true;lastState=st;updateNetworkStatus(st);return st;}catch(e){if(!Number.isInteger(e?.status))espConnected=false;return null;}},
    refresh:async()=>{try{const st=await espRequest(ESP_API.state,undefined,'GET',3500);espConnected=true;lastState=st;updateNetworkStatus(st);if(Date.now()-lastConfigSyncAt>30000){const epoch=configEpoch;espRequest(ESP_API.configState,undefined,'GET',5000).then(cfg=>{if(epoch===configEpoch){setDeviceCache(cfg.storage||{});lastConfigSyncAt=Date.now();}}).catch(()=>{});}const last=Number(rawGet.call(localStorage,'sh_device_time_sync')||0);if(!st?.status?.timeValid||Date.now()-last>3600000){espRequest(ESP_API.time,{epoch:Math.floor(Date.now()/1000),offsetMinutes:-new Date().getTimezoneOffset()},'POST',3000).then(ts=>{if(ts?.ok)rawSet.call(localStorage,'sh_device_time_sync',String(Date.now()));}).catch(()=>{});}for(const [k,p] of pendingConfig){mirrorConfig(k,p);}return st;}catch(e){if(!Number.isInteger(e?.status))espConnected=false;return null;}}};
  // Background reconciliation: the UI and command handlers are already available.
  if(espConnected){
    (async()=>{
      try{
        const epoch=configEpoch;const cfg=await espRequest(ESP_API.configState,undefined,'GET',5000);
        if(epoch!==configEpoch)return;
        initial.storage=cfg.storage||{};lastConfigSyncAt=Date.now();setDeviceCache(initial.storage);
        if(pendingConfig.size)await Promise.all([...pendingConfig].map(([k,p])=>mirrorConfig(k,p)));
        const migrationMarker='delta_v174_device_migration_done';
        if(rawGet.call(localStorage,migrationMarker)!=='1'){
          const remote=initial.storage||{},jobs=[];
          for(let i=0;i<localStorage.length;i++){
            const k=localStorage.key(i);
            if(k&&DEVICE_KEY(k)&&!/^sh_light_[0-5]$/.test(k)&&!pendingConfig.has(k)&&!Object.prototype.hasOwnProperty.call(remote,k)){
              const v=rawGet.call(localStorage,k);if(v!==null)jobs.push(mirrorConfig(k,{key:k,value:v}));
            }
          }
          const results=await Promise.all(jobs);
          if(results.every(Boolean))rawSet.call(localStorage,migrationMarker,'1');
        }
      }catch(e){}
    })();
    espRequest(ESP_API.time,{epoch:Math.floor(Date.now()/1000),offsetMinutes:-new Date().getTimezoneOffset()},'POST',3000)
      .then(ts=>{if(ts?.ok)rawSet.call(localStorage,'sh_device_time_sync',String(Date.now()));}).catch(()=>{});
  }

  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')window.SmartHomeESP?.pollState?.();});

  // One-time Wi-Fi onboarding. The decision lives in ESP32 Preferences, not browser storage.
  if(initial?.network?.wifiSetupDone===false){setTimeout(()=>{const wantsHome=window.confirm('برای دانلود یک‌باره مدل گفتار فارسی و دسترسی گوشی به اینترنت، می‌خواهی دستگاه به وای‌فای خانه وصل شود؟\n\nشبکه محلی دستگاه همچنان روشن می‌ماند.');if(wantsHome){showPage('settings');const mode=document.getElementById('wifiMode'),fields=document.getElementById('wifiFields');if(mode){mode.value='home';mode.dataset.userTouched='1';}if(fields)fields.style.display='block';const msg=document.getElementById('wifiSaved');if(msg)msg.textContent='نام و رمز وای‌فای خانه را وارد کن؛ دستگاه آن‌ها را ذخیره می‌کند.';document.getElementById('wifiName')?.focus();}else{window.SmartHomeESP?.command('wifi_setup_done',{});}},900);}

  /* Existing v6.36 interface logic starts below. */
const $=s=>document.querySelector(s), $$=s=>Array.from(document.querySelectorAll(s));
function uiMessage(fa,en){let lang='fa';try{lang=localStorage.getItem('sh_language')||'fa'}catch{}return lang==='en'?en:fa;}
function uiDigits(value){let out=String(value);let lang='fa';try{lang=localStorage.getItem('sh_language')||'fa'}catch{};return lang==='en'?out.replace(/[۰-۹٠-٩]/g,d=>{const i='۰۱۲۳۴۵۶۷۸۹'.indexOf(d);return String(i>=0?i:'٠١٢٣٤٥٦٧٨٩'.indexOf(d))}):faDigits(out);}
// Locale-aware digit formatting: never emit Persian digits in English mode.
const faDigits=n=>{
  const raw=String(n);
  const latin=raw.replace(/[۰-۹٠-٩]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)>=0?'۰۱۲۳۴۵۶۷۸۹'.indexOf(d):'٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  let english=false;try{english=localStorage.getItem('sh_language')==='en'}catch{}
  return english ? latin.replace(/[0-9]/g,d=>d) : latin.replace(/[0-9]/g,d=>'۰۱۲۳۴۵۶۷۸۹'[+d]);
};
function updateClock(){const d=new Date();const en=(localStorage.getItem('sh_language')||'fa')==='en';const locale=en?'en-GB':'fa-IR-u-ca-persian';$('#clock').textContent=d.toLocaleTimeString(locale,{hour:'2-digit',minute:'2-digit'});$('#dateText').textContent=d.toLocaleDateString(locale,{year:'numeric',month:'long',day:'numeric'});$('#dayText').textContent=d.toLocaleDateString(locale,{weekday:'long'});}updateClock();setInterval(()=>updateClock(),15000);
const pages=['home','lighting','cooling','scenarios','settings'];let currentPage='home',pageStack=[];
function showPage(name,push=true){if(!pages.includes(name))name='home';if(push&&name!==currentPage)pageStack.push(currentPage);currentPage=name;pages.forEach(p=>$('#page-'+p).classList.toggle('active',p===name));window.scrollTo({top:0,behavior:'smooth'});}
function appBack(){if(currentPage==='home'){return;}const prev=pageStack.pop()||'home';showPage(prev,false);}
$$('[data-page]').forEach(b=>b.addEventListener('click',()=>showPage(b.dataset.page)));$$('[data-back]').forEach(b=>b.addEventListener('click',appBack));
$('#appHomeBtn')?.addEventListener('click',()=>{pageStack=[];showPage('home',false)});
$('#appBackBtn')?.addEventListener('click',appBack);

// Hardware/browser back returns within the app first instead of immediately leaving the UI.
try{history.pushState({smartHome:true},'','#app');window.addEventListener('popstate',()=>{if(currentPage!=='home'){appBack()}else{history.pushState({smartHome:true},'','#app');if(confirm(uiMessage('از صفحه خانه هوشمند خارج شوید؟','Exit the Smart Home page?'))){alert(uiMessage('برای خروج، برگه مرورگر را ببندید.','To exit, close the browser tab.'))}}});}catch{}
const bulbSvg='<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="bulb-rays" d="M24 3v4M8.5 9l3 3M39.5 9l-3 3M4 24h5M39 24h5" opacity=".8"/><path class="bulb-glass" d="M16 29c-1.9-2-3-4.8-3-7.7a11 11 0 1 1 22 0c0 3-1.1 5.7-3 7.7-1.4 1.5-2.2 3-2.2 5H18.2c0-2-.8-3.5-2.2-5Z" fill="currentColor" fill-opacity=".12"/><path d="M19 34h10M19.5 38h9M21 42h6" stroke-width="2.8"/><path d="M19 20c.4-3 2.1-4.5 5-5" opacity=".8" stroke="#fff" stroke-width="1.5"/></svg>';
const defaultLightNames=['لوستر پذیرایی ۱','لوستر پذیرایی ۲','اتاق خواب اول','اتاق خواب دوم','آشپزخانه','بالکن / پاسیو'];
const defaultLights=defaultLightNames.map((name,i)=>({name,on:false,module:i<2?1:i,channel:i===1?2:1}));
let lights=defaultLights.map((v,i)=>{try{return {...v,...JSON.parse(localStorage.getItem('sh_light_'+i)||'{}')}}catch{return {...v}}});
let applyingScenario=false;const lightStateLocalAt=Array(6).fill(0);function lightAddress(i){return {index:i,module:i<2?1:i,channel:i===1?2:1,on:!!lights[i]?.on,name:lights[i]?.name||''};}function lightTimerAddress(i){return {index:i,module:i<2?1:i,channel:i===1?2:1};}async function saveLight(i){lightStateLocalAt[i]=Date.now();try{if(window.SmartHomeESP?.cacheLocal)window.SmartHomeESP.cacheLocal('sh_light_'+i,JSON.stringify(lights[i]));else localStorage.setItem('sh_light_'+i,JSON.stringify(lights[i]));}catch{};if(applyingScenario||!window.SmartHomeESP)return false;const ok=await window.SmartHomeESP.command('set_light',lightAddress(i));if(!ok){const st=await window.SmartHomeESP.refresh?.();if(st?.status?.lights?.[i]){lights[i].on=!!st.status.lights[i].on;lights[i].name=st.status.lights[i].name||lights[i].name;renderLights();}$('#lightTimerStatus').textContent='تغییر چراغ روی دستگاه تأیید نشد؛ وضعیت واقعی دستگاه بازیابی شد.';}return ok;}
async function saveLightName(i,requested){
  window.deltaLastDeviceError='';
  requested=String(requested||'').trim();
  if(!requested||requested.length>28||!window.SmartHomeESP)return false;
  lightStateLocalAt[i]=Date.now();
  const ok=await window.SmartHomeESP.command('set_light_name',{index:i,name:requested});
  if(!ok)return false;
  lightStateLocalAt[i]=Date.now();
  lights[i].name=requested;
  try{window.SmartHomeESP.cacheLocal('sh_light_'+i,JSON.stringify(lights[i]));}catch{}
  return true;
}
function openLightRenameDialog(index){
  const oldName=lights[index]?.name||'';
  const overlay=document.createElement('div');
  overlay.setAttribute('role','presentation');
  overlay.style.cssText='position:fixed;inset:0;z-index:100000;background:#000b;display:flex;align-items:center;justify-content:center;padding:20px;';
  const panel=document.createElement('form');
  panel.setAttribute('role','dialog');panel.setAttribute('aria-modal','true');panel.setAttribute('aria-label',uiMessage('تغییر نام چراغ','Rename light'));
  panel.style.cssText='width:min(100%,360px);background:#172329;border:1px solid #52636a;border-radius:16px;padding:18px;box-shadow:0 18px 60px #000b;display:grid;gap:13px;color:#fff;';
  const heading=document.createElement('div');heading.textContent=uiMessage('نام جدید برای '+oldName,'New name for '+oldName);heading.style.cssText='font-weight:800;font-size:15px;';
  const input=document.createElement('input');input.type='text';input.value=oldName;input.maxLength=28;input.autocomplete='off';input.enterKeyHint='done';input.setAttribute('aria-label',uiMessage('نام چراغ','Light name'));input.style.cssText='box-sizing:border-box;width:100%;min-width:0;border:1px solid #657780;border-radius:10px;background:#0c1519;color:#fff;padding:13px;font:inherit;font-size:16px;outline:none;';
  const actions=document.createElement('div');actions.style.cssText='display:flex;gap:9px;justify-content:flex-end;';
  const cancel=document.createElement('button');cancel.type='button';cancel.textContent=uiMessage('انصراف','Cancel');cancel.style.cssText='border:1px solid #64747b;border-radius:9px;padding:10px 15px;background:#29383e;color:#fff;font:inherit;';
  const save=document.createElement('button');save.type='submit';save.textContent=uiMessage('ذخیره','Save');save.style.cssText='border:1px solid #baff70;border-radius:9px;padding:10px 18px;background:#baff70;color:#152018;font-weight:900;font:inherit;';
  actions.append(cancel,save);panel.append(heading,input,actions);overlay.append(panel);document.body.append(overlay);
  let closed=false;
  const close=()=>{if(closed)return;closed=true;input.blur();input.setAttribute('readonly','readonly');overlay.remove();};
  cancel.addEventListener('click',close);
  overlay.addEventListener('click',e=>{if(e.target===overlay)close();});
  panel.addEventListener('submit',async e=>{e.preventDefault();if(closed)return;const clean=input.value.trim();if(!clean){input.setCustomValidity(uiMessage('نام چراغ نمی‌تواند خالی باشد.','Light name cannot be empty.'));input.reportValidity();return;}save.disabled=true;save.textContent=uiMessage('در حال ذخیره…','Saving…');const saved=await saveLightName(index,clean);if(!saved){save.disabled=false;save.textContent=uiMessage('تلاش دوباره','Retry')+' ('+(window.deltaLastDeviceError||'save_failed')+')';return;}close();if(typeof voiceRefreshLightNameCache==='function')voiceRefreshLightNameCache();renderLights();updateScenarioLightLabels();renderScenarioCards();});
  input.addEventListener('input',()=>input.setCustomValidity(''));
  input.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();close();}});
  requestAnimationFrame(()=>{input.focus();input.select();});
}
function renderLights(){
 const grid=$('#lightsGrid');grid.innerHTML='';
 const inner=document.createElement('div');inner.className='lights-grid';inner.style.cssText='grid-template-columns:repeat(2,minmax(0,1fr));gap:10px';
 lights.forEach((l,i)=>{
  const tile=document.createElement('div');tile.className='light-tile'+(l.on?' on':'');tile.setAttribute('role','button');tile.setAttribute('tabindex','0');tile.setAttribute('aria-label',`${l.name}؛ ${l.on?'روشن':'خاموش'}`);
  tile.innerHTML=`<button class="rename-btn" type="button" aria-label="تغییر نام ${escapeHtml(l.name)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg>تغییر نام</button><div class="light-name">${escapeHtml(l.name)}</div><button class="light-toggle-hit" type="button" aria-pressed="${String(l.on)}" aria-label="${escapeHtml(l.name)}؛ تغییر وضعیت چراغ"><div class="bulb-box">${bulbSvg}</div></button><div class="light-state">${l.on?'روشن':'خاموش'}</div>`;
  const toggle=()=>{clearLightTimerLocalForOverride(i);lights[i].on=!lights[i].on;renderLights();saveLight(i);};
  tile.addEventListener('click',e=>{if(e.target.closest('.rename-btn')||e.target.closest('.light-toggle-hit'))return;toggle()});tile.addEventListener('keydown',e=>{if((e.key==='Enter'||e.key===' ')&&!e.target.closest('.rename-btn')){e.preventDefault();toggle()}});
  tile.querySelector('.light-toggle-hit').addEventListener('click',e=>{e.stopPropagation();toggle()});
  tile.querySelector('.rename-btn').addEventListener('click',e=>{e.stopPropagation();openLightRenameDialog(i);});
  inner.appendChild(tile);
 });grid.appendChild(inner);
 const count=lights.filter(l=>l.on).length;$('#lightCount').textContent=`${faDigits(count)} از ۶ روشن`;
 ['lightScheduleSelect','lightTimerSelect'].forEach(id=>{const select=$('#'+id);if(!select)return;const old=select.value;select.innerHTML=lights.map((l,i)=>`<option value="${i}">${escapeHtml(l.name)}</option>`).join('');select.value=old;});
 renderSavedLightSchedules();renderHomeLights();
}
function renderHomeLights(){
 const host=$('#homeLightsStatus'),quick=$('#homeQuickLights');
 if(host)host.innerHTML=lights.map((l,i)=>`<span class="home-light-status ${l.on?'on':''}" title="${escapeHtml(l.name)}: ${l.on?'روشن':'خاموش'}"><svg class="mini-bulb" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18h6M10 22h4M8 14.5a7 7 0 1 1 8 0c-.8.6-1 1.5-1 2.5H9c0-1-.2-1.9-1-2.5Z"/></svg><span class="mini-name">${escapeHtml(l.name)}</span></span>`).join('');
 if(!quick)return;
 quick.innerHTML=lights.map((l,i)=>`<button type="button" class="home-quick-light ${l.on?'on':''}" data-home-lamp="${i}" aria-pressed="${String(!!l.on)}" aria-label="${escapeHtml(l.name)}، ${l.on?'روشن':'خاموش'}" title="${escapeHtml(l.name)}"><svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M24 3v4M8.5 9l3 3M39.5 9l-3 3M4 24h5M39 24h5"/><path d="M16 29c-2-2-3-5-3-8a11 11 0 1 1 22 0c0 3-1 6-3 8-1.5 1.5-2 3-2 5H18c0-2-.5-3.5-2-5Z" fill="currentColor" fill-opacity=".14"/><path d="M19 35h10M20 39h8M22 43h4"/></svg><span class="home-quick-name">${escapeHtml(l.name)}</span></button>`).join('');
 quick.querySelectorAll('[data-home-lamp]').forEach(button=>button.addEventListener('click',async()=>{
  const i=Number(button.dataset.homeLamp);
  if(!Number.isInteger(i)||!lights[i])return;
  clearLightTimerLocalForOverride(i);lights[i].on=!lights[i].on;renderLights();renderHomeLights();saveLight(i);
 }));
}
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}renderLights();
const days=[['شنبه','شنبه'],['یکشنبه','یکشنبه'],['دوشنبه','دوشنبه'],['سه‌شنبه','سه‌شنبه'],['چهارشنبه','چهارشنبه'],['پنجشنبه','پنجشنبه'],['جمعه','جمعه']];
function makeDays(id){const el=$(id);days.forEach((d,i)=>{const b=document.createElement('button');b.className='day-btn'+(i<5?' active':'');b.type='button';b.textContent=d[0];b.title=d[1];b.setAttribute('aria-pressed',i<5?'true':'false');b.addEventListener('click',()=>{b.classList.toggle('active');b.setAttribute('aria-pressed',b.classList.contains('active')?'true':'false')});el.appendChild(b)})}makeDays('#lightDays');makeDays('#coolDays');
function readLightSchedules(i){
  try{
    const current=JSON.parse(localStorage.getItem('sh_light_schedules_'+i)||'null');
    if(Array.isArray(current))return current;
    const legacy=JSON.parse(localStorage.getItem('sh_light_schedule_'+i)||'null');
    if(legacy){const migrated=[{...legacy,id:legacy.id||('legacy-'+i)}];localStorage.setItem('sh_light_schedules_'+i,JSON.stringify(migrated));return migrated;}
  }catch{}
  return [];
}
function writeLightSchedules(i,list){try{const key='sh_light_schedules_'+i,value=JSON.stringify(list);localStorage.setItem(key,value);return localStorage.getItem(key)===value;}catch{return false;}}
let editingLightScheduleId=null;
function setDayButtons(selector,selected){$$(selector+' .day-btn').forEach((b,j)=>{const active=selected.includes(j);b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active))})}
function selectedDays(selector){return $$(selector+' .day-btn').map((b,i)=>b.classList.contains('active')?i:null).filter(v=>v!==null)}
function renderSavedLightSchedules(){
 const box=$('#lightScheduleList');if(!box)return;box.innerHTML='';let total=0;
 lights.forEach((l,i)=>readLightSchedules(i).forEach(data=>{total++;const item=document.createElement('div');item.className='schedule-item';const weekdayNames=['شنبه','یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنجشنبه','جمعه'];const selected=(data.days||[]).map(n=>weekdayNames[n]).filter(Boolean);item.innerHTML=`<strong>${escapeHtml(l.name)}</strong><br>روشن شدن: ${escapeHtml(data.on||'—')}　 ·　 خاموش شدن: ${escapeHtml(data.off||'—')}<br>روزهای برنامه: ${escapeHtml(selected.length?selected.join('، '):'هیچ روزی انتخاب نشده')}<div class="btn-row" style="margin-top:9px"><button class="secondary-btn" type="button" data-edit-light="${escapeHtml(String(data.id))}" data-lamp="${i}" style="padding:8px 10px;font-size:11px">ویرایش</button><button class="secondary-btn danger-btn" type="button" data-delete-light="${escapeHtml(String(data.id))}" data-lamp="${i}" style="padding:8px 10px;font-size:11px">حذف</button></div>`;
 item.querySelector('[data-edit-light]').addEventListener('click',()=>{editingLightScheduleId=data.id;$('#lightScheduleSelect').value=String(i);$('#lightOnTime').value=data.on||'19:00';$('#lightOffTime').value=data.off||'23:00';setDayButtons('#lightDays',data.days||[]);$('#saveLightSchedule').textContent='ذخیره تغییرات برنامه';$('#lightSaved').textContent=`در حال ویرایش برنامه ${l.name}؛ ذخیره کنید تا تغییرات ثبت شود.`;$('#lightOnTime').scrollIntoView({behavior:'smooth',block:'center'});});
 item.querySelector('[data-delete-light]').addEventListener('click',async()=>{const ok=writeLightSchedules(i,readLightSchedules(i).filter(x=>String(x.id)!==String(data.id)));if(!ok){$('#lightSaved').textContent='حذف برنامه در حافظه مرورگر ناموفق بود.';return;}const synced=window.SmartHomeESP?await window.SmartHomeESP.flushConfig('sh_light_schedules_'+i):false;if(String(editingLightScheduleId)===String(data.id)){editingLightScheduleId=null;$('#saveLightSchedule').textContent='ذخیره برنامه هفتگی'}renderSavedLightSchedules();$('#lightSaved').textContent=synced?`برنامه ${l.name} از حافظه دستگاه حذف شد.`:'حذف روی حافظه دستگاه تأیید نشد.';});box.appendChild(item);
 }));if(!total)box.innerHTML='<div class="notice">هنوز برنامه‌ای ذخیره نشده است.</div>';
}
function resetLightScheduleForm(){editingLightScheduleId=null;$('#lightOnTime').value='19:00';$('#lightOffTime').value='23:00';setDayButtons('#lightDays',[0,1,2,3,4]);$('#saveLightSchedule').textContent='ذخیره برنامه هفتگی';}
function loadLightSchedule(i){const arr=readLightSchedules(i);if(!arr.length){resetLightScheduleForm();$('#lightSaved').textContent=`برای ${lights[i].name} برنامه‌ای ثبت نشده؛ می‌توانید برنامه جدید اضافه کنید.`;return;}const data=arr[0];editingLightScheduleId=data.id;$('#lightOnTime').value=data.on||'19:00';$('#lightOffTime').value=data.off||'23:00';setDayButtons('#lightDays',data.days||[]);$('#saveLightSchedule').textContent='ذخیره تغییرات برنامه';$('#lightSaved').textContent=`برنامه ${lights[i].name} برای ویرایش آماده است.`;}
$('#lightScheduleSelect').addEventListener('change',()=>{resetLightScheduleForm();const i=Number($('#lightScheduleSelect').value);$('#lightSaved').textContent=`برای ${lights[i].name} برنامه جدید وارد کنید یا یکی از برنامه‌های پایین را ویرایش کنید.`;});
$('#saveLightSchedule').addEventListener('click',async()=>{const i=Number($('#lightScheduleSelect').value),on=$('#lightOnTime').value,off=$('#lightOffTime').value,daysSelected=selectedDays('#lightDays');if(!Number.isInteger(i)||i<0||i>5||!/^([01]\d|2[0-3]):[0-5]\d$/.test(on)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(off)||on===off||!daysSelected.length){$('#lightSaved').textContent='چراغ، ساعت‌ها و حداقل یک روز معتبر انتخاب کنید؛ ساعت روشن و خاموش نباید یکسان باشد.';return;}const key='sh_light_schedules_'+i,arr=readLightSchedules(i),data={id:editingLightScheduleId||('ls-'+Date.now()+'-'+Math.random().toString(36).slice(2,7)),lamp:i,on,off,days:daysSelected};let next;if(editingLightScheduleId!==null){const found=arr.some(x=>String(x.id)===String(editingLightScheduleId));next=found?arr.map(x=>String(x.id)===String(editingLightScheduleId)?data:x):[...arr,data];}else next=[...arr,data];if(!writeLightSchedules(i,next)){$('#lightSaved').textContent='ذخیره در حافظه مرورگر ناموفق بود؛ فضای ذخیره‌سازی را بررسی کنید.';return;}let synced=false;if(window.SmartHomeESP)synced=await window.SmartHomeESP.flushConfig(key);editingLightScheduleId=null;resetLightScheduleForm();renderSavedLightSchedules();$('#lightSaved').textContent=window.SmartHomeESP?.isConnected?.()?(synced?'برنامه روی حافظه دستگاه ذخیره شد.':'ذخیره روی دستگاه تأیید نشد؛ برنامه اجرا نخواهد شد.'):'برنامه در گوشی ذخیره شد؛ برای اجرای خودکار صفحه برنامه باید باز باشد.';});

// هر چراغ تایمر مستقل خودش را دارد؛ پایان تایمر تا تأیید خاموشی از دستگاه حفظ می‌شود.
let lightTimers={};try{lightTimers=JSON.parse(localStorage.getItem('sh_light_timers')||'{}')||{}}catch{lightTimers={}}
function persistLightTimers(){try{localStorage.setItem('sh_light_timers',JSON.stringify(lightTimers))}catch{}}
function renderLightTimers(){
 const box=$('#lightTimerList');if(!box)return;box.innerHTML='';
 // تایمر منقضی‌شده از فهرست حذف می‌شود؛ pendingOff فقط برای پیگیری خاموشی دستگاه باقی می‌ماند.
 const active=Object.entries(lightTimers).filter(([i,t])=>t&&Number(t.end)>Date.now());
 if(!active.length){box.innerHTML='<div class="notice">'+uiMessage('هنوز تایمر فعالی تنظیم نشده است.','No active timers.')+'</div>';return}
 active.sort((a,b)=>Number(a[0])-Number(b[0])).forEach(([idx,t])=>{
  const i=Number(idx),remain=Math.max(0,Math.ceil((Number(t.end)-Date.now())/1000));
  const h=Math.floor(remain/3600),m=Math.floor(remain%3600/60),sec=remain%60;
  const item=document.createElement('div');item.className='schedule-item';
  const state=t.pendingOff?uiMessage('زمان تمام شده؛ در انتظار تأیید خاموشی دستگاه.','Expired; waiting for device OFF confirmation.'):uiMessage('با پایان زمان، این چراغ خاموش می‌شود.','This light will turn off when the timer ends.');
  item.innerHTML=`<strong>${escapeHtml(lights[i]?.name||uiMessage(`چراغ ${i+1}`,`Light ${i+1}`))}</strong><br>${uiMessage('زمان باقی‌مانده: ','Time remaining: ')}<span data-countdown="${i}">${faDigits(String(h).padStart(2,'0'))}:${faDigits(String(m).padStart(2,'0'))}:${faDigits(String(sec).padStart(2,'0'))}</span><br><span data-timer-state="${i}">${state}</span><div style="margin-top:8px"><button class="secondary-btn danger-btn" type="button" data-cancel-timer="${i}" style="padding:8px 12px;font-size:11px">${uiMessage('لغو این تایمر','Cancel this timer')}</button></div>`;
  item.querySelector('[data-cancel-timer]').addEventListener('click',async()=>{const ok=await clearLightTimerForOverride(i);renderLightTimers();$('#lightTimerStatus').textContent=ok?uiMessage(`تایمر ${lights[i].name} روی دستگاه لغو شد.`,`Timer for ${lights[i].name} was cancelled on the device.`):uiMessage('لغو تایمر روی دستگاه تأیید نشد؛ ارتباط را بررسی کنید.','Device did not confirm timer cancellation; check the connection.');});
  box.appendChild(item);
 });
}
const lightTimerOffInFlight=new Set();
const lightTimerRetryAt={};
const lightTimerGeneration=Array(8).fill(0);
let lightTimerSuppressed=new Set();try{const saved=JSON.parse(localStorage.getItem('sh_light_timer_suppressed')||'[]');if(Array.isArray(saved))lightTimerSuppressed=new Set(saved.map(Number).filter(i=>Number.isInteger(i)&&i>=0&&i<6));}catch{}
function persistLightTimerSuppressed(){try{localStorage.setItem('sh_light_timer_suppressed',JSON.stringify([...lightTimerSuppressed]));}catch{}}
function clearLightTimerLocalForOverride(i){
 if(!Number.isInteger(i)||i<0||i>5)return;
 lightTimerGeneration[i]++;lightTimerSuppressed.add(i);persistLightTimerSuppressed();delete lightTimers[i];delete lightTimerRetryAt[i];persistLightTimers();renderLightTimers();
}
function clearLightTimerForOverride(i){
 if(!Number.isInteger(i)||i<0||i>5)return;
 // Any newer manual/voice/scenario/weekly command supersedes an expired timer.
 lightTimerGeneration[i]++;lightTimerSuppressed.add(i);persistLightTimerSuppressed();delete lightTimers[i];delete lightTimerRetryAt[i];persistLightTimers();renderLightTimers();
 if(window.SmartHomeESP)return window.SmartHomeESP.command('cancel_light_timer',lightTimerAddress(i)).catch(()=>false);
 return Promise.resolve(false);
}
async function finishLightTimer(i,t){
 if(lightTimerOffInFlight.has(i)||!lightTimers[i])return;
 const generation=lightTimerGeneration[i];
 const now=Date.now();if(Number(lightTimerRetryAt[i]||0)>now)return;
 lightTimerOffInFlight.add(i);lightTimerRetryAt[i]=now+2000;
 try{
  if(!window.SmartHomeESP?.isConnected?.()){
   if(lights[i]){lights[i].on=false;await saveLight(i);}
   delete lightTimers[i];delete lightTimerRetryAt[i];lightTimerGeneration[i]++;persistLightTimers();renderLights();renderLightTimers();
   $('#lightTimerStatus').textContent=uiMessage(`تایمر ${lights[i]?.name||'چراغ'} در گوشی تمام شد و وضعیت محلی خاموش شد.`,`Phone timer expired; local light state switched off.`);return;
  }
  t.pendingOff=true;lightTimers[i]=t;persistLightTimers();
  const state=$(`[data-timer-state="${i}"]`);
  if(state)state.textContent=uiMessage('زمان تمام شده؛ دستگاه در حال اجرای خاموشی است.','Expired; the device is executing the OFF action.');
  const st=await window.SmartHomeESP.refresh?.();
  if(generation!==lightTimerGeneration[i]||!lightTimers[i])return;
  const deviceTimer=st?.status?.lightTimers?.[String(i)];
  const actual=st?.status?.lights?.[i]?.on;
  if(!deviceTimer&&actual===false){
   if(lights[i])lights[i].on=false;
   delete lightTimers[i];delete lightTimerRetryAt[i];lightTimerGeneration[i]++;
   persistLightTimers();renderLights();renderLightTimers();
   $('#lightTimerStatus').textContent=uiMessage(`تایمر ${lights[i]?.name||'چراغ'} در دستگاه تمام شد و خاموشی تأیید شد.`,`Device timer expired and OFF was confirmed.`);
  }
 }catch(e){console.warn('Light timer status refresh',e);}
 finally{lightTimerOffInFlight.delete(i);}
}
function updateLightTimers(){
 const now=Date.now();let changed=false;
 Object.entries(lightTimers).forEach(([idx,t])=>{
  const i=Number(idx);if(!t||!Number.isFinite(Number(t.end)))return;
  const remaining=Math.max(0,Math.ceil((Number(t.end)-now)/1000));
  const el=$(`[data-countdown="${i}"]`);
  if(remaining<=0){if(!t.pendingOff){t.pendingOff=true;lightTimers[i]=t;changed=true;}if(el)el.textContent='۰۰:۰۰:۰۰';finishLightTimer(i,lightTimers[i]);return;}
  const h=Math.floor(remaining/3600),m=Math.floor(remaining%3600/60),sec=remaining%60;
  if(el)el.textContent=`${faDigits(String(h).padStart(2,'0'))}:${faDigits(String(m).padStart(2,'0'))}:${faDigits(String(sec).padStart(2,'0'))}`;
 });
 if(changed){persistLightTimers();renderLightTimers();}
}
$('#startLightTimer').addEventListener('click',async()=>{
 const h=Math.max(0,Math.min(23,Number($('#lightTimerHours').value)||0)),m=Math.max(0,Math.min(59,Number($('#lightTimerMinutes').value)||0)),total=h*3600+m*60;
 if(!total){$('#lightTimerStatus').textContent=uiMessage('مدت تایمر باید بیشتر از صفر باشد.','Timer duration must be greater than zero.');return;}
 const i=Number($('#lightTimerSelect').value);if(!Number.isInteger(i)||i<0||i>5){$('#lightTimerStatus').textContent=uiMessage('چراغ انتخاب‌شده معتبر نیست.','Selected light is invalid.');return;}
 if(!window.SmartHomeESP){$('#lightTimerStatus').textContent=uiMessage('رابط محلی آماده نیست؛ تایمر شروع نشد.','Local interface is unavailable; timer was not started.');return;}
 lightTimerGeneration[i]++;lightTimerSuppressed.delete(i);persistLightTimerSuppressed();delete lightTimerRetryAt[i];
 $('#startLightTimer').disabled=true;$('#lightTimerStatus').textContent=uiMessage('در حال ثبت تایمر روی دستگاه…','Saving timer on the device…');
 try{
   const ok=await window.SmartHomeESP.command('start_light_timer',{...lightTimerAddress(i),durationSec:total});
   if(!ok){$('#lightTimerStatus').textContent=uiMessage('ثبت تایمر ناموفق بود؛ ساعت و ارتباط دستگاه را بررسی کنید و دوباره تلاش کنید.','Device rejected the timer; light state was not changed. Sync device time.');return;}
   lightTimers[i]={end:Date.now()+total*1000,durationSec:total,pendingOff:false};persistLightTimers();lights[i].on=true;renderLights();renderLightTimers();
   $('#lightTimerStatus').textContent=window.SmartHomeESP.isConnected?.()?uiMessage(`تایمر ${lights[i].name} روی دستگاه ذخیره شد و در پایان خاموش می‌شود.`,`Timer for ${lights[i].name} was saved on the device and will switch it off at the end.`):uiMessage(`تایمر ${lights[i].name} در گوشی ذخیره شد؛ برای اجرا، صفحه برنامه باید باز باشد.`,`Timer saved on this phone; keep the app page running for execution.`);
 }finally{$('#startLightTimer').disabled=false;}
});
$('#cancelLightTimer').addEventListener('click',async()=>{const i=Number($('#lightTimerSelect').value);const ok=await clearLightTimerForOverride(i);$('#lightTimerStatus').textContent=ok?uiMessage(`تایمر ${lights[i].name} روی دستگاه لغو شد.`,`Timer for ${lights[i].name} was cancelled on the device.`):uiMessage('لغو تایمر روی دستگاه تأیید نشد؛ ارتباط را بررسی کنید.','Device did not confirm timer cancellation; check the connection.');});
setInterval(updateLightTimers,250);document.addEventListener('visibilitychange',()=>{if(!document.hidden)updateLightTimers()});window.addEventListener('focus',updateLightTimers);window.addEventListener('pageshow',updateLightTimers);renderLightTimers();renderSavedLightSchedules();
let coolingMode=['off','slow','fast'].includes(localStorage.getItem('sh_cool_mode'))?localStorage.getItem('sh_cool_mode'):'off',coolTimerEnd=Number(localStorage.getItem('sh_cool_timer')||0)||null,coolTimerInterval=null;
let coolingStateLocalAt=0,pumpStateLocalAt=0;
renderHomeCooling();
function renderHomeCooling(){const host=$('#homeCoolingStatus'),symbol=$('#homeCoolingSymbol');if(!host)return;const label=coolingMode==='off'?uiMessage('خاموش','Off'):coolingMode==='slow'?uiMessage('روشن (کند)','On (low)'):uiMessage('روشن (تند)','On (high)');host.textContent=label;host.classList.toggle('on',coolingMode!=='off');if(symbol){symbol.classList.toggle('on',coolingMode!=='off');const icons={off:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v8"/><path d="M6.2 6.2a8 8 0 1 0 11.6 0"/></svg>',slow:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 12c-1-5 1-8 3-8 3 0 3 4-1 8 5-1 8 1 8 3 0 3-4 3-8-1 1 5-1 8-3 8-3 0-3-4 1-8-5 1-8-1-8-3 0-3 4-3 8 1Z"/><circle cx="12" cy="12" r="2"/></svg>',fast:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9.5"/><path d="M12 10c-1-4 1-6 2.5-6 2.5 0 2.5 3.5-.5 7 4-1 6 1 6 2.5 0 2.5-3.5 2.5-7-.5 1 4-1 6-2.5 6-2.5 0-2.5-3.5.5-7-4 1-6-1-6-2.5 0-2.5 3.5-2.5 7 .5Z"/></svg>'};symbol.innerHTML=icons[coolingMode]||icons.off;}}
function setCooling(mode){if(!['off','slow','fast'].includes(mode))return false;const previousMode=coolingMode,previousPump=pumpOn;const nextPump=mode!=='off'?true:(previousMode!=='off'?false:previousPump);const changed=previousMode!==mode||previousPump!==nextPump;coolingMode=mode;pumpOn=nextPump;if(changed){try{localStorage.setItem('sh_cool_mode',mode);localStorage.setItem('sh_pump_on',pumpOn?'1':'0');}catch{}};if(typeof renderPump==='function')renderPump();$$('[data-mode]').forEach(b=>b.classList.toggle('active',b.dataset.mode===mode));$('#coolingStatus').textContent=mode==='off'?uiMessage('کولر خاموش است','Cooler is off'):mode==='slow'?uiMessage('کولر روی دور کند است','Cooler is running at low speed'):uiMessage('کولر روی دور تند است','Cooler is running at high speed');renderHomeCooling();renderHomeCoolingButtons();}
let pumpOn=localStorage.getItem('sh_pump_on')==='1'||coolingMode!=='off';function renderPump(){const b=$('#pumpToggle');if(!b)return;b.textContent=pumpOn?uiMessage('پمپ روشن','Pump ON'):uiMessage('پمپ خاموش','Pump OFF');b.setAttribute('aria-pressed',String(pumpOn));b.classList.toggle('active',pumpOn);}$('#pumpToggle')?.addEventListener('click',async()=>{const next=!pumpOn;const ok=window.SmartHomeESP?await window.SmartHomeESP.command('set_pump',{on:next}):false;if(ok){pumpStateLocalAt=Date.now();pumpOn=next;renderPump();}else{const status=$('#coolingStatus');if(status)status.textContent=uiMessage('فرمان پمپ اجرا نشد؛ هنگام روشن بودن کولر پمپ باید روشن بماند.','Pump command rejected; the pump must remain on while cooling.');}});renderPump();
function renderHomeCoolingButtons(){document.querySelectorAll('[data-home-cooling]').forEach(b=>{const active=b.dataset.homeCooling===coolingMode;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));});}
function runHomeCoolingQuick(mode,button){const target=document.querySelector(`[data-mode=\"${mode}\"]`);if(target){target.click();return true;}return false;}
document.querySelectorAll('[data-home-cooling]').forEach(b=>b.addEventListener('click',()=>runHomeCoolingQuick(b.dataset.homeCooling,b)));
$$('[data-mode]').forEach(b=>b.addEventListener('click',async()=>{const mode=b.dataset.mode;b.disabled=true;try{const ok=window.SmartHomeESP?await window.SmartHomeESP.command('set_cooling',{mode,manual:true}):false;if(!ok&&!window.SmartHomeESP?.isConnected?.()){coolingStateLocalAt=Date.now();setCooling(mode);$('#coolingStatus').textContent='فرمان فقط در گوشی ذخیره شد؛ برای تغییر رله باید دستگاه متصل باشد.';}else if(!ok){const st=await window.SmartHomeESP.refresh?.();if(st?.status?.coolingMode)setCooling(st.status.coolingMode);$('#coolingStatus').textContent='فرمان کولر تأیید نشد؛ اتصال دستگاه یا فعال بودن سناریو را بررسی کنید.';return;}if(coolRepeatState){clearInterval(coolRepeatInterval);coolRepeatInterval=null;coolRepeatState=null;try{localStorage.removeItem('sh_cool_repeat')}catch{}$('#coolRepeatStatus').textContent=uiMessage('تکرار خودکار به‌دلیل فرمان دستی لغو شد.','Repeating automation cancelled by manual command.');}clearInterval(coolTimerInterval);coolTimerInterval=null;coolTimerEnd=null;coolTimerPendingOff=false;coolingStateLocalAt=Date.now();setCooling(mode);$('#coolingStatus').textContent=mode==='off'?'فرمان خاموشی تأیید شد.':'فرمان روشن‌شدن کولر تأیید شد.';}finally{b.disabled=false;}}));
let coolTimerFinishing=false,coolTimerPendingOff=false,coolTimerRetryAt=0;
async function finishCoolingTimer(){
 if(coolTimerFinishing||!coolTimerPendingOff||Date.now()<coolTimerRetryAt)return;
 coolTimerFinishing=true;coolTimerRetryAt=Date.now()+2000;
 try{
  if(!window.SmartHomeESP?.isConnected?.()){
   if(window.SmartHomeESP)await window.SmartHomeESP.command('set_cooling',{mode:'off',manual:true});
   setCooling('off');coolTimerPendingOff=false;coolTimerEnd=null;try{localStorage.removeItem('sh_cool_timer')}catch{};clearInterval(coolTimerInterval);coolTimerInterval=null;
   $('#coolTimerStatus').textContent=uiMessage('تایمر در گوشی تمام شد؛ وضعیت محلی کولر خاموش شد.','Phone timer expired; local cooler state switched off.');return;
  }
  const st=await window.SmartHomeESP.refresh?.();
  const deviceTimer=st?.status?.coolingTimer?.endEpochMs;
  const actual=st?.status?.coolingMode;
  if(!deviceTimer&&actual==='off'){
   coolTimerPendingOff=false;coolTimerEnd=null;try{localStorage.removeItem('sh_cool_timer')}catch{};clearInterval(coolTimerInterval);coolTimerInterval=null;
   setCooling('off');
   $('#coolTimerStatus').textContent=uiMessage('تایمر در دستگاه تمام شد و خاموشی کولر تأیید شد.','Device timer expired and cooler OFF was confirmed.');
  }
 }catch(e){console.warn('Cooling timer status refresh',e);}
 finally{coolTimerFinishing=false;}
}
function showTimer(){if(!coolTimerEnd&&!coolTimerPendingOff){$('#coolTimerStatus').textContent='';return}if(coolTimerPendingOff){$('#coolTimerStatus').textContent=uiMessage('زمان تمام شد؛ در حال خاموش‌کردن کولر و حذف تایمر…','Timer expired; turning cooler OFF and clearing timer…');finishCoolingTimer();return}const remain=Math.max(0,Math.ceil((coolTimerEnd-Date.now())/1000));if(remain<=0){coolTimerPendingOff=true;$('#coolTimerStatus').textContent=uiMessage('زمان تمام شد؛ در حال خاموش‌کردن کولر…','Timer expired; turning cooler OFF…');finishCoolingTimer();return}const h=Math.floor(remain/3600),m=Math.floor(remain%3600/60),s=remain%60;$('#coolTimerStatus').textContent=uiMessage('زمان باقی‌مانده: ','Time remaining: ')+`${faDigits(String(h).padStart(2,'0'))}:${faDigits(String(m).padStart(2,'0'))}:${faDigits(String(s).padStart(2,'0'))}`;}
if(coolTimerEnd){showTimer();coolTimerInterval=setInterval(showTimer,1000);}
$('#startCoolTimer').addEventListener('click',async()=>{const h=Math.max(0,Math.min(23,Number($('#coolHours').value)||0)),m=Math.max(0,Math.min(59,Number($('#coolMinutes').value)||0)),sec=h*3600+m*60;if(!sec){$('#coolTimerStatus').textContent=uiMessage('مدت زمان را بیشتر از صفر وارد کنید.','Enter a duration greater than zero.');return}const mode=coolingMode==='fast'?'fast':'slow';const ok=window.SmartHomeESP?await window.SmartHomeESP.command('start_cooling_timer',{durationSec:sec,mode}):false;if(!ok){$('#coolTimerStatus').textContent='ثبت تایمر روی دستگاه تأیید نشد؛ ساعت و ارتباط دستگاه را بررسی کنید.';return;}if(coolRepeatState){clearInterval(coolRepeatInterval);coolRepeatInterval=null;coolRepeatState=null;try{localStorage.removeItem('sh_cool_repeat')}catch{}}clearInterval(coolTimerInterval);coolTimerPendingOff=false;coolTimerRetryAt=0;coolTimerEnd=Date.now()+sec*1000;try{localStorage.setItem('sh_cool_timer',String(coolTimerEnd));}catch{};setCooling(mode);showTimer();coolTimerInterval=setInterval(showTimer,1000);$('#coolTimerStatus').textContent=window.SmartHomeESP?.isConnected?.()?uiMessage('تایمر روی دستگاه ذخیره شد؛ کولر در پایان زمان خاموش می‌شود.','Timer saved on device; cooler will turn off at the deadline.'):uiMessage('تایمر در گوشی ذخیره شد؛ برای اجرای آن صفحه برنامه باید باز باشد.','Timer saved on this phone; keep the app page running for execution.');});$('#cancelCoolTimer').addEventListener('click',async()=>{const ok=window.SmartHomeESP?await window.SmartHomeESP.command('cancel_cooling_timer',{}):false;if(!ok){$('#coolTimerStatus').textContent='لغو تایمر روی دستگاه تأیید نشد.';return;}clearInterval(coolTimerInterval);coolTimerInterval=null;coolTimerEnd=null;coolTimerPendingOff=false;try{localStorage.removeItem('sh_cool_timer')}catch{};$('#coolTimerStatus').textContent=uiMessage('تایمر لغو شد.','Timer cancelled.')});
// تایمر تکرارشونده کولر: روشن و خاموش در چرخه‌های مستقل و قابل تنظیم
let coolRepeatInterval=null,coolRepeatState=null;
function persistCoolRepeat(){try{localStorage.setItem('sh_cool_repeat',JSON.stringify(coolRepeatState))}catch{}}
function repeatTick(){if(!coolRepeatState)return;const now=Date.now();let changed=false;let guard=0;while(now>=coolRepeatState.phaseEnd&&guard++<10000){coolRepeatState.phase=coolRepeatState.phase==='on'?'off':'on';const duration=coolRepeatState.phase==='on'?coolRepeatState.onMs:coolRepeatState.offMs;coolRepeatState.phaseEnd+=duration;changed=true;}if(changed&&!window.SmartHomeESP?.isConnected?.()){const nextMode=coolRepeatState.phase==='on'?coolRepeatState.mode:'off';/* Offline display fallback only: never send a manual command after reconnect, because it would cancel the autonomous device repeat. */setCooling(nextMode);}const left=Math.max(0,Math.ceil((coolRepeatState.phaseEnd-now)/1000));const h=Math.floor(left/3600),m=Math.floor(left%3600/60),sec=left%60;$('#coolRepeatStatus').textContent=uiMessage('تکرار فعال است؛ اکنون ','Repeating timer active; the cooler is currently ')+(coolRepeatState.phase==='on'?uiMessage('روشن','on'):uiMessage('خاموش','off'))+uiMessage('. تغییر وضعیت بعدی: ','. Next change in: ')+`${faDigits(String(h).padStart(2,'0'))}:${faDigits(String(m).padStart(2,'0'))}:${faDigits(String(sec).padStart(2,'0'))}`;}
$('#startCoolRepeat').addEventListener('click',async()=>{const val=id=>Math.max(0,Math.min(23,Number($('#'+id).value)||0));const min=id=>Math.max(0,Math.min(59,Number($('#'+id).value)||0));const onMs=(val('coolOnHours')*3600+min('coolOnMinutes')*60)*1000,offMs=(val('coolOffHours')*3600+min('coolOffMinutes')*60)*1000;if(!onMs||!offMs){$('#coolRepeatStatus').textContent=uiMessage('مدت روشن و مدت خاموش بودن هر دو باید بیشتر از صفر باشند.','Both on-time and off-time must be greater than zero.');return}const mode=coolingMode==='fast'?'fast':'slow';const ok=window.SmartHomeESP?await window.SmartHomeESP.command('start_cooling_repeat',{onDurationSec:onMs/1000,offDurationSec:offMs/1000,mode}):false;if(!ok){$('#coolRepeatStatus').textContent='ذخیره چرخه تکرار روی دستگاه تأیید نشد.';return;}clearInterval(coolTimerInterval);coolTimerInterval=null;coolTimerEnd=null;coolTimerPendingOff=false;clearInterval(coolRepeatInterval);coolRepeatState={onMs,offMs,phase:'on',phaseEnd:Date.now()+onMs,mode};setCooling(mode);persistCoolRepeat();repeatTick();coolRepeatInterval=setInterval(repeatTick,1000);});
$('#cancelCoolRepeat').addEventListener('click',async()=>{const ok=window.SmartHomeESP?await window.SmartHomeESP.command('cancel_cooling_repeat',{}):false;if(!ok){$('#coolRepeatStatus').textContent='لغو چرخه روی دستگاه تأیید نشد.';return;}clearInterval(coolRepeatInterval);coolRepeatInterval=null;coolRepeatState=null;try{localStorage.removeItem('sh_cool_repeat')}catch{}setCooling('off');$('#coolRepeatStatus').textContent=uiMessage('تایمر تکرارشونده لغو شد و کولر خاموش شد.','Repeating timer cancelled and cooler turned off.');});
try{const savedRepeat=JSON.parse(localStorage.getItem('sh_cool_repeat')||'null');if(savedRepeat&&savedRepeat.onMs>0&&savedRepeat.offMs>0&&['on','off'].includes(savedRepeat.phase)&&Number.isFinite(Number(savedRepeat.phaseEnd))){coolRepeatState=savedRepeat;repeatTick();coolRepeatInterval=setInterval(repeatTick,1000)}else if(savedRepeat)localStorage.removeItem('sh_cool_repeat')}catch{}
function readCoolSchedules(){try{const current=JSON.parse(localStorage.getItem('sh_cool_schedules')||'null');if(Array.isArray(current))return current;const legacy=JSON.parse(localStorage.getItem('sh_cool_schedule')||'null');if(legacy){const migrated=[{...legacy,id:legacy.id||'legacy-cool'}];localStorage.setItem('sh_cool_schedules',JSON.stringify(migrated));return migrated}}catch{}return []}
function writeCoolSchedules(list){try{const value=JSON.stringify(list);localStorage.setItem('sh_cool_schedules',value);return localStorage.getItem('sh_cool_schedules')===value;}catch{return false;}}
let editingCoolScheduleId=null;
function resetCoolScheduleForm(){editingCoolScheduleId=null;$('#coolStart').value='14:00';$('#coolEnd').value='17:00';setDayButtons('#coolDays',[0,1,2,3,4]);$('#saveCoolSchedule').textContent=uiMessage('ذخیره برنامه جدید','Save New Schedule');}
function renderSavedCoolSchedule(){const box=$('#coolScheduleList');if(!box)return;const list=readCoolSchedules();box.innerHTML='';if(!list.length){box.innerHTML=`<div class="notice">${uiMessage('هنوز برنامه‌ای ذخیره نشده است.','No saved schedules yet.')}</div>`;return}const weekdayNamesFa=['شنبه','یکشنبه','دوشنبه','سه‌شنبه','چهارشنبه','پنجشنبه','جمعه'],weekdayNamesEn=['Saturday','Sunday','Monday','Tuesday','Wednesday','Thursday','Friday'];const days=uiMessage('fa','en')==='en'?weekdayNamesEn:weekdayNamesFa;list.forEach(data=>{const selected=(data.days||[]).map(n=>days[n]).filter(Boolean);const item=document.createElement('div');item.className='schedule-item';item.innerHTML=`<strong>${uiMessage('برنامه هفتگی کولر','Weekly Cooling Schedule')}</strong><br>${uiMessage('شروع سرمایش: ','Cooling starts: ')}${escapeHtml(data.start||'—')}<br>${uiMessage('پایان سرمایش: ','Cooling ends: ')}${escapeHtml(data.end||'—')}<br>${uiMessage('روزهای اجرا: ','Active days: ')}${escapeHtml(selected.length?selected.join(uiMessage('fa','en')==='en'?', ': '، '):uiMessage('هیچ روزی انتخاب نشده','No days selected'))}<div class="btn-row" style="margin-top:9px"><button class="secondary-btn" type="button" data-edit-cool="${escapeHtml(String(data.id))}" style="padding:8px 10px;font-size:11px">${uiMessage('ویرایش','Edit')}</button><button class="secondary-btn danger-btn" type="button" data-delete-cool="${escapeHtml(String(data.id))}" style="padding:8px 10px;font-size:11px">${uiMessage('حذف','Delete')}</button></div>`;item.querySelector('[data-edit-cool]').addEventListener('click',()=>{editingCoolScheduleId=data.id;$('#coolStart').value=data.start||'14:00';$('#coolEnd').value=data.end||'17:00';setDayButtons('#coolDays',data.days||[]);$('#saveCoolSchedule').textContent=uiMessage('ذخیره تغییرات برنامه','Save Schedule Changes');$('#coolSaved').textContent=uiMessage('برنامه انتخاب‌شده برای ویرایش آماده است.','Selected schedule is ready to edit.');$('#coolStart').scrollIntoView({behavior:'smooth',block:'center'});});item.querySelector('[data-delete-cool]').addEventListener('click',async()=>{const ok=writeCoolSchedules(readCoolSchedules().filter(x=>String(x.id)!==String(data.id)));if(!ok){$('#coolSaved').textContent=uiMessage('حذف برنامه در حافظه مرورگر ناموفق بود.','Could not delete schedule from browser storage.');return;}const synced=window.SmartHomeESP?await window.SmartHomeESP.flushConfig('sh_cool_schedules'):false;if(String(editingCoolScheduleId)===String(data.id))resetCoolScheduleForm();renderSavedCoolSchedule();$('#coolSaved').textContent=synced?uiMessage('برنامه از حافظه دستگاه حذف شد.','Schedule removed from device.'):uiMessage('حذف روی حافظه دستگاه تأیید نشد.','Device deletion was not confirmed.');});box.appendChild(item)});}
$('#saveCoolSchedule').addEventListener('click',async()=>{const start=$('#coolStart').value,end=$('#coolEnd').value,daysSelected=selectedDays('#coolDays');if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(end)||start===end||!daysSelected.length){$('#coolSaved').textContent=uiMessage('ساعت شروع و پایان معتبر و حداقل یک روز انتخاب کنید؛ ساعت‌ها نباید یکسان باشند.','Choose valid start/end times and at least one day; times cannot be identical.');return;}const list=readCoolSchedules(),data={id:editingCoolScheduleId||('cs-'+Date.now()+'-'+Math.random().toString(36).slice(2,7)),start,end,days:daysSelected};let next;if(editingCoolScheduleId!==null){const found=list.some(x=>String(x.id)===String(editingCoolScheduleId));next=found?list.map(x=>String(x.id)===String(editingCoolScheduleId)?data:x):[...list,data];}else next=[...list,data];if(!writeCoolSchedules(next)){$('#coolSaved').textContent=uiMessage('ذخیره در حافظه مرورگر ناموفق بود؛ فضای ذخیره‌سازی را بررسی کنید.','Browser storage failed; check available storage.');return;}const synced=window.SmartHomeESP?await window.SmartHomeESP.flushConfig('sh_cool_schedules'):false;resetCoolScheduleForm();$('#coolSaved').textContent=window.SmartHomeESP?.isConnected?.()?(synced?uiMessage('برنامه روی حافظه دستگاه ذخیره شد.','Schedule saved on device.'):uiMessage('ذخیره روی دستگاه تأیید نشد؛ برنامه اجرا نخواهد شد.','Device save was not confirmed; schedule will not run.')):uiMessage('برنامه در گوشی ذخیره شد؛ برای اجرای خودکار صفحه برنامه باید باز باشد.','Schedule saved on this phone; keep the app page running for execution.');renderSavedCoolSchedule();});renderSavedCoolSchedule();
// Phone-local weekly scheduler runs while this page is open; when connected, the ESP32 also stores and runs the same schedule.
const weeklyLampRuntime=Array(8).fill(null);const weeklyLampManualOverride=Array(8).fill(false);let weeklyCoolRuntime=null,weeklyCoolManualOverride=false;
// Weekday identity is calendar-independent: JS Sunday=0 maps to the same Saturday=0..Friday=6 index used by ESP32 tm_wday.
function weeklyDayIndex(date){return (date.getDay()+1)%7;}
function minuteOfDay(date){return date.getHours()*60+date.getMinutes();}
function parseMinute(hhmm){if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(hhmm||'')))return null;const [h,m]=hhmm.split(':').map(Number);return h*60+m;}
function scheduleIsActive(schedule,date,startField,endField){const start=parseMinute(schedule?.[startField]),end=parseMinute(schedule?.[endField]),days=Array.isArray(schedule?.days)?schedule.days:[];if(start===null||end===null||start===end||!days.length)return false;const now=minuteOfDay(date),today=weeklyDayIndex(date),yesterday=(today+6)%7;if(start<end)return days.includes(today)&&now>=start&&now<end;return (days.includes(today)&&now>=start)||(days.includes(yesterday)&&now<end);}
function runWeeklySchedules(){
 // When the ESP32 is reachable, its autonomous scheduler is authoritative.
 // Running the phone fallback at the same time would send manual commands and
 // could delete/override the very schedule being executed.
 if(window.SmartHomeESP?.isConnected?.())return;
 try{const activeScenes=JSON.parse(localStorage.getItem('sh_scenarios_v2')||'[]');if(Array.isArray(activeScenes)&&activeScenes.some(sc=>sc.enabled===true))return;}catch{}
 const now=new Date();
 for(let i=0;i<6;i++){
  const schedules=readLightSchedules(i),active=schedules.some(sc=>scheduleIsActive(sc,now,'on','off'));
  if(!active){
   if(weeklyLampRuntime[i]===true&&!weeklyLampManualOverride[i]&&lights[i]?.on){lights[i].on=false;try{if(window.SmartHomeESP?.cacheLocal)window.SmartHomeESP.cacheLocal('sh_light_'+i,JSON.stringify(lights[i]));else localStorage.setItem('sh_light_'+i,JSON.stringify(lights[i]));}catch{}renderLights();}
   weeklyLampManualOverride[i]=false;weeklyLampRuntime[i]=false;continue;
  }
  if(weeklyLampManualOverride[i])continue;
  if(weeklyLampRuntime[i]===null||weeklyLampRuntime[i]===false){
   weeklyLampRuntime[i]=true;
   // Phone-only fallback updates the browser copy without issuing set_light,
   // because set_light is a manual override that intentionally deletes schedules.
   if(!!lights[i]?.on!==true){lights[i].on=true;try{if(window.SmartHomeESP?.cacheLocal)window.SmartHomeESP.cacheLocal('sh_light_'+i,JSON.stringify(lights[i]));else localStorage.setItem('sh_light_'+i,JSON.stringify(lights[i]));}catch{}renderLights();}
  }
 }
 const coolSchedules=readCoolSchedules(),coolActive=coolSchedules.some(sc=>scheduleIsActive(sc,now,'start','end'));
 if(!coolActive){if(weeklyCoolRuntime===true&&!weeklyCoolManualOverride)setCooling('off');weeklyCoolManualOverride=false;weeklyCoolRuntime=false;}
 else if(!weeklyCoolManualOverride&&(weeklyCoolRuntime===null||weeklyCoolRuntime===false)){weeklyCoolRuntime=true;setCooling('slow');}
}
runWeeklySchedules();setInterval(runWeeklySchedules,10000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)runWeeklySchedules()});window.addEventListener('focus',runWeeklySchedules);
let ambientTemp=(()=>{const raw=localStorage.getItem('sh_ambient_temp'),v=Number(raw),at=Number(localStorage.getItem('sh_ambient_temp_at')||0);return raw!==null&&Number.isFinite(v)&&v>=0&&v<=80&&at>0&&Date.now()-at<=15000?v:NaN;})();
const colorStops=[{p:0,c:[35,145,255]},{p:.28,c:[42,213,235]},{p:.5,c:[255,231,67]},{p:.73,c:[255,158,48]},{p:1,c:[255,60,69]}];
function mixColor(a,b,t){return a.map((v,i)=>Math.round(v+(b[i]-v)*t))}function rgb(c){return `rgb(${c[0]},${c[1]},${c[2]})`}function colorAt(t){t=Math.max(0,Math.min(1,t));for(let i=0;i<colorStops.length-1;i++){const a=colorStops[i],b=colorStops[i+1];if(t<=b.p)return mixColor(a.c,b.c,(t-a.p)/(b.p-a.p))}return colorStops.at(-1).c}
function drawSegmentArc(groupId,cx,cy,radius,count,progress,w,h,glowId){const g=$(groupId);if(!g)return;g.innerHTML='';const ns='http://www.w3.org/2000/svg';for(let i=0;i<count;i++){const t=i/(count-1),angle=Math.PI-(Math.PI*t),x=cx+radius*Math.cos(angle),y=cy-radius*Math.sin(angle),col=colorAt(t);const rect=document.createElementNS(ns,'rect');rect.setAttribute('x',x-w/2);rect.setAttribute('y',y-h/2);rect.setAttribute('width',w);rect.setAttribute('height',h);rect.setAttribute('rx',Math.min(2,w/3));rect.setAttribute('transform',`rotate(${90-180*t} ${x} ${y})`);rect.setAttribute('fill',rgb(col));rect.setAttribute('opacity',t<=progress?1:.13);if(t<=progress&&glowId)rect.setAttribute('filter',`url(#${glowId})`);g.appendChild(rect)}}
function renderGauge(){
 const number=$('#tempNumber'),description=$('#tempDescription'),dot=$('#tempDot'),brandTemp=$('#brandTemp');
 if(!Number.isFinite(ambientTemp)||ambientTemp<0||ambientTemp>80){
  number.textContent='—';number.style.fill='currentColor';number.style.color='currentColor';
  description.textContent=uiMessage('در انتظار دمای معتبر سنسور','Waiting for valid sensor data');dot.style.background='currentColor';dot.style.boxShadow='none';
  drawSegmentArc('#gaugeSegments',170,128,112,25,0,11,22,'segGlow');drawSegmentArc('#brandSegments',75,69,54,19,0,6.2,12,'brandSegGlow');
  brandTemp.textContent='—';brandTemp.setAttribute('fill','currentColor');return;
 }
 const progress=Math.max(.03,Math.min(1,(ambientTemp-10)/30));const col=colorAt(progress),css=rgb(col);
 drawSegmentArc('#gaugeSegments',170,128,112,25,progress,11,22,'segGlow');drawSegmentArc('#brandSegments',75,69,54,19,progress,6.2,12,'brandSegGlow');
 number.textContent=`${faDigits(ambientTemp)}°`;number.style.fill=css;number.style.color=css;dot.style.background=css;dot.style.boxShadow=`0 0 12px ${css},0 0 22px ${css}`;
 description.textContent=ambientTemp<18?'دمای پایین':ambientTemp<25?'دمای خنک':ambientTemp<30?'دمای معتدل':ambientTemp<35?'دمای گرم':'دمای بالا';
 brandTemp.textContent=`${faDigits(ambientTemp)}°`;brandTemp.setAttribute('fill',css);
}
renderGauge();
setInterval(()=>{const at=Number(localStorage.getItem('sh_ambient_temp_at')||0);if((!at||Date.now()-at>15000)&&Number.isFinite(ambientTemp)){ambientTemp=NaN;rawRemove.call(localStorage,'sh_ambient_temp');rawRemove.call(localStorage,'sh_ambient_temp_at');renderGauge();}},5000);
const scenarioStorageKey='sh_scenarios_v2';
const defaultScenarios=[
 {id:'night',name:'حالت شب',icon:'☾',builtIn:true,lights:['off','off','off','off','off','off'],cooling:'off'},
 {id:'away',name:'خروج از خانه',icon:'⇥',builtIn:true,lights:['off','off','off','off','off','off'],cooling:'off'},
 {id:'welcome',name:'ورود به خانه',icon:'⌂',builtIn:true,lights:['on','keep','keep','keep','keep','keep'],cooling:'keep'},
 {id:'rest',name:'استراحت',icon:'✧',builtIn:true,lights:['on','off','off','off','keep','keep'],cooling:'keep'}
];
let scenarios=[];let editingScenarioId=null;
try{const stored=JSON.parse(localStorage.getItem(scenarioStorageKey)||'null');if(Array.isArray(stored)&&stored.length){scenarios=stored.map(x=>{const validRestore=!!x?._restore;return {...x,enabled:x.enabled===true,lights:Array.from({length:6},(_,i)=>Array.isArray(x.lights)?(x.lights[i]||'keep'):'keep')};});}}catch{}
if(!scenarios.length)scenarios=defaultScenarios.map(x=>({...x,enabled:false,lights:x.lights.slice()}));
async function persistScenarios(){
  const serialized=JSON.stringify(scenarios);
  try{if(window.SmartHomeESP?.cacheLocal)window.SmartHomeESP.cacheLocal(scenarioStorageKey,serialized);else localStorage.setItem(scenarioStorageKey,serialized);if(localStorage.getItem(scenarioStorageKey)!==serialized)throw new Error('بررسی ذخیره‌سازی ناموفق بود.');}
  catch(e){$('#scenarioEditorMsg').textContent='ذخیره سناریو در حافظه مرورگر ناموفق بود؛ فضای ذخیره‌سازی را بررسی کنید.';$('#sceneStatus').textContent='سناریو ذخیره نشد.';return false;}
  if(typeof voiceRebuildRecognizerGrammar==='function')voiceRebuildRecognizerGrammar();
  if(!window.SmartHomeESP){ $('#sceneStatus').textContent='سناریو در حافظه همین مرورگر ذخیره شد.';return true; }
  if(!window.SmartHomeESP.isConnected?.()){ $('#sceneStatus').textContent='سناریو در حافظه همین گوشی ذخیره شد؛ اجرای محلی در دسترس است.';return true; }
  const synced=await window.SmartHomeESP.saveScenarioConfig(serialized);
  if(!synced){$('#sceneStatus').textContent='ذخیره سناریو روی دستگاه تأیید نشد.';return false;}
  return true;
}
function scenarioCoolingLabel(v){return v==='off'?'کولر خاموش':v==='slow'?'کولر دور کند':v==='fast'?'کولر دور تند':'کولر بدون تغییر';}
function scenarioSummary(s){const lampNames=s.lights.map((v,i)=>v==='keep'?null:`${lights[i].name}: ${v==='on'?'روشن':'خاموش'}`).filter(Boolean);return `${lampNames.length?lampNames.join('، '):'وضعیت چراغ‌ها بدون تغییر'}؛ ${scenarioCoolingLabel(s.cooling)}`;}
function renderHomeScenarioStatus(){
 const host=$('#homeScenarioStatus');
 const active=scenarios.filter(s=>s.enabled===true);
 if(host)host.innerHTML=active.length?active.map(s=>`<span class="home-scenario-status-item">${escapeHtml(s.name)} فعال</span>`).join(''):'<span class="home-scenarios-empty">سناریوی فعالی نیست</span>';
 const quick=$('#homeScenarioQuickList');
 if(!quick)return;
 if(!scenarios.length){quick.innerHTML='<div class="home-scenario-quick-empty">هنوز سناریویی ساخته نشده است؛ از تنظیمات سناریوها یک سناریو بسازید.</div>';return;}
 quick.innerHTML=scenarios.map(sc=>`<div class="home-scenario-quick-item"><strong>${escapeHtml(sc.name)}</strong><button type="button" data-home-scene-toggle="${escapeHtml(String(sc.id))}" aria-pressed="${String(sc.enabled===true)}">${sc.enabled?'غیرفعال کردن':'فعال کردن'}</button></div>`).join('');
 quick.querySelectorAll('[data-home-scene-toggle]').forEach(btn=>btn.addEventListener('click',async()=>{const scene=scenarios.find(x=>String(x.id)===String(btn.dataset.homeSceneToggle));if(!scene||btn.disabled)return;btn.disabled=true;const result=$('#homeScenarioQuickStatus');if(result)result.textContent='در حال اجرای فرمان…';const wasEnabled=scene.enabled===true;let ok=false;try{ok=await setScenarioEnabled(scene.id,!wasEnabled);if(result)result.textContent=ok?(!wasEnabled?'سناریو فعال و اجرا شد.':'سناریو غیرفعال شد.'):'فرمان سناریو ناموفق بود؛ وضعیت اتصال را بررسی کنید.';}catch(e){if(result)result.textContent='خطا در اجرای سناریو؛ ارتباط دستگاه را بررسی کنید.';}renderScenarioCards();const status=$('#homeScenarioQuickList');if(status)status.dataset.lastResult=ok?'success':'failure';}));
}

function scenarioApplyCooling(mode){if(!['off','slow','fast'].includes(mode))return;const b=document.querySelector(`[data-mode="${mode}"]`);if(b)b.click();else{setCooling(mode);if(window.SmartHomeESP)window.SmartHomeESP.command('set_cooling',{mode,manual:true});}}
async function setScenarioEnabled(id,enabled){
  let s=scenarios.find(x=>String(x.id)===String(id));if(!s){deltaDiag('S107','سناریو در رابط پیدا نشد');return false;}
  if(!window.SmartHomeESP){$('#sceneStatus').textContent='رابط محلی برنامه آماده نیست.';return false;}
  // Reconnect before syncing the scenario list. Previously an offline
  // persistScenarios() returned true without uploading anything; sendCommand
  // could then reconnect and issue apply_scenario against an older device list.
  if(!window.SmartHomeESP.isConnected?.())await window.SmartHomeESP.refresh?.();
  if(!window.SmartHomeESP.isConnected?.()){deltaDiag('S102','ارتباط دستگاه');$('#sceneStatus').textContent='ارتباط با دستگاه برقرار نیست؛ سناریو اجرا نشد.';return false;}
  // The device owns enabled flags. Never upload a stale browser list before
  // toggling: that can undo a previous command or restore old output states.
  try {
    if(!await window.SmartHomeESP.flushConfig('sh_scenarios_v2')){deltaDiag('S101',window.deltaLastDeviceError||'ذخیره تنظیمات سناریو');$('#sceneStatus').textContent='ذخیره سناریو روی دستگاه تأیید نشد.';return false;}
    const cfg=await window.SmartHomeESP.getConfig();
    let deviceList=[];try{deviceList=JSON.parse(cfg.sh_scenarios_v2||'[]');}catch{throw new Error('invalid_device_scenarios');}
    if(!Array.isArray(deviceList))throw new Error('invalid_device_scenarios');
    if(!deviceList.some(x=>String(x.id)===String(id))){
      // A built-in or newly created scene may not exist on the device yet.
      // Preserve device-owned flags and other scenes when adding it.
      const merged=[...deviceList,...scenarios.filter(x=>!deviceList.some(y=>String(y.id)===String(x.id))).map(x=>({...x,enabled:false}))];
      if(!await window.SmartHomeESP.saveScenarioConfig(JSON.stringify(merged))){deltaDiag('S105',window.deltaLastDeviceError||'ثبت فهرست سناریو');$('#sceneStatus').textContent='ذخیره سناریو روی دستگاه تأیید نشد.';return false;}
      window.SmartHomeESP.cacheLocal(scenarioStorageKey,JSON.stringify(merged));
    }
  } catch(e){deltaDiag('S106','دریافت فهرست سناریو');$('#sceneStatus').textContent='دریافت سناریو از دستگاه ناموفق بود.';return false;}
  const ok=await window.SmartHomeESP.command(enabled?'apply_scenario':'disable_scenario',{id:String(id)});
  if(!ok){$('#sceneStatus').textContent='اجرای سناریو ناموفق بود: '+(window.deltaLastDeviceError||'command_rejected');return false;}
  // sendCommand may have reconnected during its own refresh; determine the
  // transport state only after the command has been acknowledged. A stale
  // pre-command false value used to clear visible timers after a successful run.
  const connected=!!window.SmartHomeESP.isConnected?.();
  if(connected){
    const st=await window.SmartHomeESP.refresh?.();try{await window.SmartHomeESP.getConfig?.();const latest=JSON.parse(localStorage.getItem(scenarioStorageKey)||'[]');if(Array.isArray(latest))scenarios=latest;}catch{}
    if(st?.status?.lights)st.status.lights.forEach((l,i)=>{if(i<6&&lights[i])lights[i].on=!!l.on;});
    if(st?.status?.coolingMode)coolingMode=st.status.coolingMode;
    if(st?.status?.pumpOn!==undefined)pumpOn=!!st.status.pumpOn;
  }else{
    lightTimers={};persistLightTimers();clearInterval(coolTimerInterval);coolTimerInterval=null;coolTimerEnd=null;coolTimerPendingOff=false;try{localStorage.removeItem('sh_cool_timer')}catch{};
    clearInterval(coolRepeatInterval);coolRepeatInterval=null;coolRepeatState=null;try{localStorage.removeItem('sh_cool_repeat')}catch{};
    weeklyLampRuntime.fill(null);weeklyCoolRuntime=null;
    try{scenarios=JSON.parse(localStorage.getItem(scenarioStorageKey)||'[]');}catch{}
    for(let i=0;i<6;i++){try{lights[i].on=!!JSON.parse(localStorage.getItem('sh_light_'+i)||'{}').on;}catch{}}
    coolingMode=localStorage.getItem('sh_cool_mode')||'off';pumpOn=localStorage.getItem('sh_pump_on')==='1';renderPump();
  }
  renderScenarioCards();renderLights();renderHomeCooling();renderHomeCoolingButtons();
  $('#sceneStatus').textContent=connected?(enabled?`سناریوی «${s.name}» در دستگاه فعال شد.`:`سناریوی «${s.name}» غیرفعال شد و وضعیت قبلی بازگشت.`):(enabled?`سناریوی «${s.name}» در حافظه گوشی اجرا شد؛ فقط وضعیت محلی تغییر کرد.`:`سناریوی «${s.name}» در گوشی غیرفعال شد و وضعیت قبلی محلی بازگشت.`);
  return true;
}
function renderScenarioCards(){const box=$('#scenarioCards');box.innerHTML='';renderHomeScenarioStatus();const guideScenes=$('#voiceGuideScenarioCommands');if(guideScenes)guideScenes.innerHTML=scenarios.length?scenarios.map(sc=>`• ${escapeHtml(sc.name)} فعال (اجرا و فعال‌سازی)<br>• ${escapeHtml(sc.name)} غیرفعال<br>• ${escapeHtml(sc.name)} اجرا`).join('<br>'):'هنوز سناریویی ذخیره نشده است.';if(!scenarios.length){box.innerHTML='<div class="notice">هنوز سناریویی ذخیره نشده است.</div>';return;}scenarios.forEach(s=>{const card=document.createElement('div');card.className='scenario-card';card.innerHTML=`<div class="scenario-card-head"><div class="scenario-icon">${escapeHtml(s.icon||'✦')}</div><div style="min-width:0;flex:1"><div class="scenario-card-title">${escapeHtml(s.name)}</div><div class="scenario-card-summary">${escapeHtml(scenarioSummary(s))}</div><div class="scenario-card-summary" style="color:${s.enabled?'var(--green)':'var(--muted)'}">${s.enabled?'● فعال':'○ غیرفعال'}</div></div></div><div class="scenario-card-actions"><button class="primary-btn" type="button" data-run-scenario="${escapeHtml(String(s.id))}">▶ اجرای سناریو</button><button class="secondary-btn" type="button" data-toggle-scenario="${escapeHtml(String(s.id))}">${s.enabled?'غیرفعال کردن':'فعال و اجرا'}</button><button class="secondary-btn" type="button" data-edit-scenario="${escapeHtml(String(s.id))}">ویرایش</button>${s.builtIn?'<span class="scenario-default-tag" style="align-self:center;color:var(--muted);font-size:10px">پیش‌فرض</span>':`<button class="secondary-btn danger-btn" type="button" data-delete-scenario="${escapeHtml(String(s.id))}">حذف</button>`}</div>`;
card.querySelector('[data-run-scenario]').addEventListener('click',async e=>{const b=e.currentTarget;b.disabled=true;const ok=await runScenario(s.id);renderScenarioCards();b.disabled=false;if(!ok&&!$('#sceneStatus').textContent.includes(':'))$('#sceneStatus').textContent='اجرای سناریو ناموفق بود؛ اتصال و ذخیره سناریو را بررسی کنید.';});card.querySelector('[data-toggle-scenario]').addEventListener('click',async e=>{const b=e.currentTarget;b.disabled=true;const ok=s.enabled?await setScenarioEnabled(s.id,false):await runScenario(s.id);renderScenarioCards();b.disabled=false;if(!ok&&!$('#sceneStatus').textContent.includes(':'))$('#sceneStatus').textContent='تغییر وضعیت سناریو ناموفق بود؛ اتصال و ذخیره سناریو را بررسی کنید.';});card.querySelector('[data-edit-scenario]').addEventListener('click',()=>openScenarioEditor(s.id));const del=card.querySelector('[data-delete-scenario]');if(del)del.addEventListener('click',async()=>{if(s.enabled){const restored=await setScenarioEnabled(s.id,false);if(!restored)return;}scenarios=scenarios.filter(x=>String(x.id)!==String(s.id));const saved=await persistScenarios();renderScenarioCards();if(String(editingScenarioId)===String(s.id))resetScenarioEditor();$('#sceneStatus').textContent=saved?`سناریوی «${s.name}» حذف شد.`:'حذف روی دستگاه تأیید نشد.';});box.appendChild(card);});}
function buildScenarioLightFields(){const box=$('#scenarioLightFields');box.innerHTML='';lights.forEach((light,i)=>{const row=document.createElement('div');row.className='scenario-light-row';row.innerHTML=`<label for="scenarioLight${i}">${escapeHtml(light.name)}</label><select class="field" id="scenarioLight${i}" data-scenario-light="${i}"><option value="keep">بدون تغییر</option><option value="on">روشن</option><option value="off">خاموش</option></select>`;box.appendChild(row);});}
function updateScenarioLightLabels(){lights.forEach((light,i)=>{const label=$(`[for="scenarioLight${i}"]`);if(label)label.textContent=light.name;});}
function resetScenarioEditor(){editingScenarioId=null;$('#scenarioName').value='';for(let i=0;i<6;i++)$('#scenarioLight'+i).value='keep';$('#scenarioCooling').value='keep';$('#scenarioEditorTitle').textContent='ساخت سناریوی دلخواه';$('#saveScenarioBtn').textContent='▣ ذخیره سناریو';$('#scenarioEditorMsg').textContent='';}
function openScenarioEditor(id){const s=scenarios.find(x=>String(x.id)===String(id));if(!s)return;editingScenarioId=s.id;$('#scenarioName').value=s.name;for(let i=0;i<6;i++)$('#scenarioLight'+i).value=s.lights[i]||'keep';$('#scenarioCooling').value=s.cooling||'keep';$('#scenarioEditorTitle').textContent=s.builtIn?'ویرایش سناریوی آماده':'ویرایش سناریوی دلخواه';$('#saveScenarioBtn').textContent='▣ ذخیره تغییرات';$('#scenarioEditorMsg').textContent='تغییرات را ذخیره کنید تا برای دفعات بعد باقی بمانند.';$('#scenarioEditorPanel').scrollIntoView({behavior:'smooth',block:'start'});}
async function runScenario(id){return setScenarioEnabled(id,true);}

$('#saveScenarioBtn').addEventListener('click',async()=>{const saveBtn=$('#saveScenarioBtn');if(saveBtn.disabled)return;const name=$('#scenarioName').value.trim();if(!name){$('#scenarioEditorMsg').textContent='لطفاً برای سناریو یک نام وارد کنید.';$('#scenarioName').focus();return;}const previous=scenarios.map(x=>({...x,lights:x.lights.slice()}));const data={name,icon:editingScenarioId?((scenarios.find(x=>String(x.id)===String(editingScenarioId))||{}).icon||'✦'):'✦',lights:Array.from({length:6},(_,i)=>$('#scenarioLight'+i).value),cooling:$('#scenarioCooling').value};if(editingScenarioId!==null){const idx=scenarios.findIndex(x=>String(x.id)===String(editingScenarioId));if(idx>=0)scenarios[idx]={...scenarios[idx],...data};else scenarios.push({id:'custom-'+Date.now(),...data,enabled:false,builtIn:false});}else{scenarios.push({id:'custom-'+Date.now()+'-'+Math.random().toString(36).slice(2,7),...data,enabled:false,builtIn:false});}saveBtn.disabled=true;const ok=await persistScenarios();saveBtn.disabled=false;if(ok){if(!window.SmartHomeESP?.isConnected?.()&&scenarios.some(x=>x.enabled===true))rebuildLocalScenarioOutputs();$('#scenarioEditorMsg').textContent='سناریو ذخیره شد.';if(!window.SmartHomeESP?.isConnected?.())$('#sceneStatus').textContent='سناریو در حافظه همین مرورگر ذخیره شد.';else if(!$('#sceneStatus').textContent.includes('همگام‌سازی'))$('#sceneStatus').textContent='سناریو ذخیره شد؛ برای اجرا، دکمه اجرای سناریو را بزنید.';}else{window.SmartHomeESP?.discardFailedScenarioSave?.(JSON.stringify(scenarios));scenarios=previous;try{window.SmartHomeESP?.cacheLocal?.(scenarioStorageKey,JSON.stringify(previous));}catch{}$('#scenarioEditorMsg').textContent='ذخیره تأیید نشد؛ دوباره تلاش کنید.';}renderScenarioCards();if(ok)resetScenarioEditor();});
$('#newScenarioBtn').addEventListener('click',()=>{resetScenarioEditor();$('#scenarioEditorPanel').scrollIntoView({behavior:'smooth',block:'start'});});$('#cancelScenarioEdit').addEventListener('click',resetScenarioEditor);
buildScenarioLightFields();renderScenarioCards();
$('#wifiMode').addEventListener('change',()=>{$('#wifiMode').dataset.userTouched='1';$('#wifiFields').style.display=$('#wifiMode').value==='home'?'block':'none'});
$('#connectLocalNow')?.addEventListener('click',async()=>{const btn=$('#connectLocalNow'),msg=$('#tunnelUiStatus');btn.disabled=true;msg.textContent='در حال جست‌وجوی دستگاه در شبکه محلی؛ اگر مرورگر اجازه خواست، دسترسی شبکه محلی را تأیید کن…';try{const st=await window.SmartHomeESP.connectLocal();const n=st?.network||{};msg.textContent='اتصال محلی برقرار شد؛ IP دستگاه: '+(n.staIp||'دریافت شد')+'. تونل: '+(n.tunnelOnline?'آنلاین':'در حال آماده‌سازی');$('#tunnelAddressStatus').textContent='آدرس محلی: '+(n.localHost||'delta-home.local')+' · تونل: '+(n.tunnelUrl||'هنوز آنلاین نشده');}catch(e){msg.textContent='اتصال محلی برقرار نشد؛ مطمئن شو گوشی و میکرو به وای‌فای خانه وصل‌اند و اجازه شبکه محلی را داده‌ای.';}finally{btn.disabled=false;}});
const savedTunnelUrl=(()=>{try{return localStorage.getItem('deltaEspApiBase')||'';}catch(e){return '';}})();if($('#tunnelUrlInput')&&savedTunnelUrl)$('#tunnelUrlInput').value=savedTunnelUrl;
const savedLocalBase=(()=>{try{return localStorage.getItem('deltaEspLocalBase')||'';}catch(e){return '';}})();if($('#localIpInput')&&savedLocalBase)$('#localIpInput').value=savedLocalBase.replace(/^http:\/\//,'');
$('#saveLocalIp')?.addEventListener('click',()=>{const value=$('#localIpInput').value.trim();try{window.SmartHomeESP.setLocalBase(value);}catch(e){$('#tunnelUiStatus').textContent='IP محلی معتبر وارد کن؛ نمونه: 192.168.1.15';}});
$('#saveTunnelUrl')?.addEventListener('click',async()=>{const value=$('#tunnelUrlInput').value.trim(),token=$('#tunnelTokenInput').value.trim(),btn=$('#saveTunnelUrl'),msg=$('#tunnelUiStatus');if(!token){msg.textContent='نصاب باید توکن تونل را نیز وارد کند.';return;}btn.disabled=true;msg.textContent='در حال ذخیره آدرس و توکن تونل روی حافظه میکرو…';try{const ok=await window.SmartHomeESP.setTunnelConfig(token,value);if(ok){try{localStorage.setItem('deltaEspApiBase',new URL(value).origin+new URL(value).pathname.replace(/\/$/,''));}catch{}$('#tunnelTokenInput').value='';msg.textContent='تنظیمات تونل روی میکرو ذخیره شد؛ پس از راه‌اندازی مجدد، لینک اختصاصی گوشی مشتری را بسازید.';}else msg.textContent='ذخیره تنظیمات تونل تأیید نشد.';}catch(e){msg.textContent=e?.message||'آدرس یا توکن تونل معتبر نیست.';}finally{btn.disabled=false;}});
$('#testTunnelNow')?.addEventListener('click',async()=>{const btn=$('#testTunnelNow'),msg=$('#tunnelUiStatus');btn.disabled=true;msg.textContent='در حال آزمایش ارتباط مستقیم HTTPS با تونل…';try{const st=await window.SmartHomeESP.testTunnel();msg.textContent='آزمایش موفق: تونل HTTPS پاسخ داد و وضعیت دستگاه دریافت شد.';const n=st?.network||{};$('#tunnelAddressStatus').textContent='تونل آنلاین: '+(n.tunnelUrl||'HTTPS')+' · IP خانه: '+(n.staIp||'—');}catch(e){msg.textContent='آزمایش ناموفق؛ ابتدا اتصال محلی را برقرار کن، توکن را ثبت کن و پس از آنلاین‌شدن تونل دوباره امتحان کن.';}finally{btn.disabled=false;}});
$('#shareDeviceLink')?.addEventListener('click',async()=>{const value=$('#tunnelUrlInput')?.value.trim()||(()=>{try{return localStorage.getItem('deltaEspApiBase')||'';}catch{return '';}})();const msg=$('#tunnelUiStatus');try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.href.length>220)throw new Error('آدرس تونل HTTPS معتبر نیست');if(!window.SmartHomeESP?.isConnected?.())await window.SmartHomeESP?.refresh?.();if(!window.SmartHomeESP?.isConnected?.())throw new Error('برای ساخت لینک امن، ابتدا از شبکه داخلی به دستگاه وصل شو.');msg.textContent='در حال آزمایش آدرس HTTPS تونل از بیرون…';await window.SmartHomeESP.testTunnel();if(!window.crypto?.getRandomValues)throw new Error('مرورگر امکان ساخت کلید امن را ندارد.');const bytes=new Uint8Array(32);crypto.getRandomValues(bytes);const newPassword=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');msg.textContent='در حال ساخت رمز اختصاصی و امن برای این دستگاه…';const rotated=await window.SmartHomeESP.command('set_api_password',{password:newPassword});if(!rotated)throw new Error('تغییر رمز اختصاصی دستگاه تأیید نشد؛ لینک ساخته نشد.');deviceApiPassword=newPassword;try{localStorage.setItem('deltaDevicePassword',newPassword);sessionStorage.setItem('deltaDevicePassword',newPassword);}catch{}const link=new URL(location.pathname,DEFAULT_APP_ORIGIN);const pairParams=new URLSearchParams({deltaDevice:u.origin+u.pathname.replace(/\/$/,''),deltaKey:newPassword});link.hash='app&'+pairParams.toString();const text=link.href;if(navigator.share){try{await navigator.share({title:'خانه هوشمند دلتا',text:'لینک خصوصی اتصال به دستگاه دلتا',url:text});msg.textContent='رمز اختصاصی دستگاه ساخته شد و لینک خصوصی ارسال شد. لینک را فقط برای مالک دستگاه بفرست.';}catch(shareError){if(shareError?.name==='AbortError'){window.prompt('اشتراک لغو شد؛ لینک خصوصی را کپی کن:',text);msg.textContent='اشتراک لغو شد؛ رمز جدید ذخیره شده است. لینک نمایش‌داده‌شده را فقط برای مالک دستگاه بفرست.';}else if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);msg.textContent='اشتراک مستقیم انجام نشد؛ لینک خصوصی کپی شد. فقط برای مالک دستگاه بفرست.';}else{window.prompt('لینک خصوصی دستگاه را کپی کن:',text);}}}else if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(text);msg.textContent='رمز اختصاصی ساخته شد و لینک خصوصی کپی شد؛ فقط برای مالک دستگاه ارسال کن.';}else{window.prompt('لینک خصوصی دستگاه را کپی کن:',text);}}catch(e){msg.textContent=e?.message||'ابتدا اتصال داخلی و آدرس تونل را بررسی کن.';}});
$('#saveTunnelToken')?.addEventListener('click',async()=>{const token=$('#tunnelTokenInput').value.trim(),btn=$('#saveTunnelToken'),msg=$('#tunnelUiStatus');if(!/^[0-9a-fA-F]{48}$/.test(token)){msg.textContent='توکن باید دقیقاً ۴۸ رقم یا حرف هگز باشد.';return;}btn.disabled=true;msg.textContent='در حال ذخیره امن توکن روی میکرو…';try{const ok=await window.SmartHomeESP.setTunnelToken(token);$('#tunnelTokenInput').value='';msg.textContent=ok?'توکن ذخیره شد؛ میکرو راه‌اندازی مجدد می‌شود و تونل را پس از اتصال به وای‌فای خانه فعال می‌کند.':'ذخیره توکن تأیید نشد؛ ابتدا اتصال محلی را برقرار کن.';}catch(e){msg.textContent='ذخیره ناموفق بود؛ ابتدا از دکمه اتصال محلی استفاده کن.';}finally{btn.disabled=false;}});
$('#scanWifi').addEventListener('click',async()=>{const btn=$('#scanWifi'),box=$('#wifiScanResults');btn.disabled=true;btn.textContent=uiMessage('در حال جست‌وجوی شبکه‌ها…','Scanning nearby networks…');box.style.display='block';box.innerHTML='<div class="notice">'+uiMessage('در حال اسکن همه کانال‌های وای‌فای…','Scanning all Wi-Fi channels…')+'</div>';try{const nets=await window.SmartHomeESP.scanWifi();box.innerHTML='';if(!nets.length){box.innerHTML='<div class="notice">'+uiMessage('شبکه‌ای پیدا نشد؛ دوباره جست‌وجو کن.','No networks found. Try again.')+'</div>';return;}nets.sort((a,b)=>(b.rssi||-100)-(a.rssi||-100));nets.forEach(n=>{const item=document.createElement('button');item.type='button';item.className='secondary-btn';item.style.cssText='width:100%;text-align:right;margin:3px 0';const lock=n.secure?'🔒':uiMessage('باز','Open');const title=n.hidden?uiMessage('شبکه مخفی (نام را دستی وارد کنید)','Hidden network (enter name manually)'):n.ssid;item.textContent=title+'  ·  '+lock+'  ·  '+n.rssi+' dBm';item.addEventListener('click',()=>{$('#wifiName').value=n.ssid||'';$('#wifiPassword').focus();if(n.hidden)$('#wifiName').focus();box.style.display='none';});box.appendChild(item);});}catch(e){const detail=String(e?.code||e?.message||e?.status||'unknown').slice(0,90);box.innerHTML='<div class="notice">'+uiMessage('جست‌وجوی شبکه انجام نشد؛ خطا: ','Wi-Fi scan failed; error: ')+detail+'</div>'; }finally{btn.disabled=false;btn.textContent=uiMessage('جست‌وجوی دوباره شبکه‌ها','Scan again');}});
// Restore credentials only in this browser on this phone; never show the password in page text.
try{const saved=JSON.parse(localStorage.getItem('sh_wifi_credentials_v1')||'null');if(saved&&saved.mode==='home'){if(!$('#wifiName').value)$('#wifiName').value=saved.ssid||'';if(!$('#wifiPassword').value)$('#wifiPassword').value=saved.password||'';}}catch{}
$('#saveWifi').addEventListener('click',async()=>{
 const status=$('#wifiSaved'),button=$('#saveWifi');
 const mode=$('#wifiMode').value,ssid=$('#wifiName').value.trim(),password=$('#wifiPassword').value;
 if(mode==='home'&&!ssid){status.textContent=uiMessage('ابتدا نام شبکه وای‌فای را وارد کنید.','Enter the Wi-Fi network name first.');return;}
 if(mode==='home'&&(password.length>63||(password.length>0&&password.length<8))){status.textContent=uiMessage('رمز وای‌فای باید خالی (برای شبکه باز) یا بین ۸ تا ۶۳ نویسه باشد.','Wi-Fi password must be blank for an open network or 8–63 characters.');return;}
 if(!window.SmartHomeESP){status.textContent=uiMessage('رابط اتصال به دستگاه آماده نیست؛ صفحه را یک‌بار تازه‌سازی کنید.','Device connection interface is unavailable; reload the page.');return;}
 const data={mode,ssid,password};button.disabled=true;status.dataset.wifiSaveInProgress='1';
 status.textContent=uiMessage('در حال ذخیره تنظیمات روی حافظه دستگاه…','Saving Wi-Fi settings to device memory…');
 let ok=false,connected=false,lastState=null,errorMessage='';
 try{
   if(!window.SmartHomeESP.isConnected?.()){
     lastState=await window.SmartHomeESP.refresh?.();
     if(!window.SmartHomeESP.isConnected?.())throw new Error('device_offline');
   }
   ok=await window.SmartHomeESP.command('set_wifi',{...data});
   if(!ok)throw new Error('save_not_confirmed');
   try{localStorage.setItem('sh_wifi_settings',JSON.stringify({mode,ssid}));localStorage.removeItem('sh_wifi_credentials_v1');}catch{}
   $('#wifiMode').dataset.userTouched='0';$('#wifiPassword').value='';
   if(mode==='home'){
     status.textContent=uiMessage('تنظیمات ذخیره شد؛ دستگاه در حال اتصال به مودم خانه است. لطفاً تا پایان بررسی صبر کنید…','Settings saved; device is connecting to the home router. Please wait…');
     for(let attempt=0;attempt<24;attempt++){
       await new Promise(resolve=>setTimeout(resolve,1250));
       lastState=await window.SmartHomeESP.pollState?.();
       const n=lastState?.network;
       if(n?.staConnected&&n?.staIp&&(!n.staSsid||n.staSsid===ssid)){connected=true;break;}
     }
   }
 }catch(e){ok=false;errorMessage=e?.message||'unknown';}
 finally{
   button.disabled=false;
   status.dataset.wifiSaveInProgress='0';
   if(lastState)updateNetworkStatus(lastState);
 }
 if(!ok){
   status.textContent=errorMessage==='device_offline'?uiMessage('ارتباط با دستگاه برقرار نیست؛ گوشی را به شبکه SmartHome-Test وصل کنید و دوباره تلاش کنید.','Device is offline; connect the phone to SmartHome-Test and try again.') : uiMessage('ذخیره تنظیمات روی دستگاه تأیید نشد؛ اتصال را بررسی کنید و دوباره بزنید.','The device did not confirm saving; check the connection and try again.');
 }else if(mode==='home'&&connected){
   const n=lastState?.network||{};
   status.replaceChildren(document.createTextNode(uiMessage(`وای‌فای خانه متصل شد. IP دستگاه: ${n.staIp||''} — شبکه SmartHome-Test همچنان فعال است. `,`Home Wi-Fi connected. Device IP: ${n.staIp||''} — SmartHome-Test remains active. `)));
   const link=document.createElement('a');link.href=`http://${n.staIp}/`;link.textContent=uiMessage('باز کردن پنل با IP خانه','Open panel at home IP');link.target='_blank';link.rel='noopener';status.append(link);
 }else if(mode==='home'){
   status.textContent=uiMessage('تنظیمات وای‌فای در حافظه دستگاه ذخیره شد، اما تا ۳۰ ثانیه اتصال برقرار نشد. نام و رمز شبکه و ۲٫۴ گیگاهرتز بودن مودم را بررسی کنید. شبکه SmartHome-Test خاموش نشده است و دستگاه دوباره تلاش می‌کند.','Wi-Fi settings were saved, but connection was not established within 30 seconds. Check SSID, password, and 2.4 GHz support. SmartHome-Test remains on; the device will retry.');
 }else{
   status.textContent=uiMessage('تنظیمات شبکه ذخیره شد؛ شبکه SmartHome-Test فعال است.','Network settings saved; SmartHome-Test remains active.');
 }
});
let autoEnabled=false;
let autoRules=[];
let activeAutoRuleId=null;
let editingAutoRuleId=null;
try{const saved=JSON.parse(localStorage.getItem('sh_auto_cooling')||'null');if(saved){autoEnabled=!!saved.enabled;$('#autoStartTemp').value=saved.start||28;$('#autoStopTemp').value=saved.stop||24;$('#autoMode').value=saved.mode||'slow';if(saved.activeId!==undefined&&saved.activeId!==null)activeAutoRuleId=saved.activeId;}}catch{}
try{const savedRules=JSON.parse(localStorage.getItem('sh_auto_rules')||'[]');if(Array.isArray(savedRules))autoRules=savedRules;}catch{}
function currentAutoValues(){return {start:Number($('#autoStartTemp').value),stop:Number($('#autoStopTemp').value),mode:$('#autoMode').value};}
async function persistAuto(){try{localStorage.setItem('sh_auto_rules',JSON.stringify(autoRules));localStorage.setItem('sh_auto_cooling',JSON.stringify({enabled:autoEnabled,activeId:activeAutoRuleId,...(getActiveAutoRule()||currentAutoValues())}));}catch{return false;}if(!window.SmartHomeESP?.isConnected?.()){$('#autoSaved').textContent='تنظیم کولر هوشمند در حافظه گوشی ذخیره شد؛ اجرای خودکار دما به دمای معتبر سنسور نیاز دارد.';return true;}const a=await window.SmartHomeESP.flushConfig('sh_auto_rules');const b=await window.SmartHomeESP.flushConfig('sh_auto_cooling');if(!a||!b){$('#autoSaved').textContent='ذخیره تنظیمات هوشمند روی دستگاه تأیید نشد.';return false;}return true;}
function getActiveAutoRule(){return autoRules.find(r=>String(r.id)===String(activeAutoRuleId))||null;}
function applyAutoRule(rule){if(!rule)return;$('#autoStartTemp').value=rule.start;$('#autoStopTemp').value=rule.stop;$('#autoMode').value=rule.mode||'slow';}
function renderAutoRules(){const box=$('#autoRuleList');box.innerHTML='';if(!autoRules.length){box.innerHTML=`<div class="notice">${uiMessage('هنوز تنظیم دمای ذخیره‌شده‌ای وجود ندارد.','No saved temperature rules yet.')}</div>`;return;}autoRules.forEach(rule=>{const item=document.createElement('div');item.className='schedule-item';const active=String(rule.id)===String(activeAutoRuleId);item.innerHTML=`<strong>${active?'✓ ':''}${active?uiMessage('تنظیم فعال هوشمند','Active Smart Rule'):uiMessage('تنظیم دمای سرمایش','Cooling Temperature Rule')}</strong><br>${uiMessage('روشن شدن کولر:','Cooler turns on:')} ${uiDigits(rule.start)}°<br>${uiMessage('خاموش شدن کولر:','Cooler turns off:')} ${uiDigits(rule.stop)}°<br>${uiMessage('حالت کولر:','Cooling mode:')} ${rule.mode==='fast'?uiMessage('تند','High'):uiMessage('کند','Low')}<div class="btn-row" style="margin-top:9px"><button class="secondary-btn" type="button" data-auto-edit="${escapeHtml(String(rule.id))}" style="padding:8px 10px;font-size:11px">${uiMessage('ویرایش','Edit')}</button><button class="secondary-btn danger-btn" type="button" data-auto-delete="${escapeHtml(String(rule.id))}" style="padding:8px 10px;font-size:11px">${uiMessage('حذف','Delete')}</button>${!active?`<button class="secondary-btn" type="button" data-auto-use="${escapeHtml(String(rule.id))}" style="padding:8px 10px;font-size:11px">${uiMessage('فعال‌سازی این تنظیم','Activate This Rule')}</button>`:''}</div>`;
item.querySelector('[data-auto-edit]').addEventListener('click',()=>{editingAutoRuleId=rule.id;applyAutoRule(rule);$('#autoFields').style.display='block';$('#saveAutoRule').textContent=uiMessage('ذخیره تغییرات','Save Changes');$('#autoSaved').textContent=uiMessage('تنظیم برای ویرایش باز شد؛ پس از ذخیره دوباره جمع می‌شود.','Rule opened for editing. Save to finish.');renderAuto();});
item.querySelector('[data-auto-delete]').addEventListener('click',async()=>{autoRules=autoRules.filter(r=>String(r.id)!==String(rule.id));if(String(activeAutoRuleId)===String(rule.id)){activeAutoRuleId=autoRules.length?autoRules[0].id:null;if(activeAutoRuleId)applyAutoRule(getActiveAutoRule());else{autoEnabled=false;$('#autoToggle').setAttribute('aria-checked','false');}}if(String(editingAutoRuleId)===String(rule.id)){editingAutoRuleId=null;$('#autoFields').style.display='none';}const saved=await persistAuto();renderAuto();renderAutoRules();if(!saved){$('#autoSaved').textContent='ذخیره تنظیمات هوشمند روی دستگاه تأیید نشد.';return;}});
const use=item.querySelector('[data-auto-use]');if(use)use.addEventListener('click',async()=>{activeAutoRuleId=rule.id;applyAutoRule(rule);const saved=await persistAuto();renderAuto();renderAutoRules();if(saved)evaluateAutoCooling();else $('#autoSaved').textContent='ذخیره تنظیمات هوشمند روی دستگاه تأیید نشد.';});box.appendChild(item);});}
function renderAuto(){const b=$('#autoToggle');b.setAttribute('aria-checked',String(autoEnabled));$('#coolAiBadge').hidden=!autoEnabled;const homeAuto=$('#homeAutoCoolingBtn');if(homeAuto){homeAuto.setAttribute('aria-pressed',String(autoEnabled));homeAuto.textContent=autoEnabled?'✦ کولر هوشمند فعال است':'✦ فعال کردن کولر هوشمند';}const active=getActiveAutoRule();if(editingAutoRuleId){$('#addAutoRule').style.display='none';}else if(active){applyAutoRule(active);$('#autoFields').style.display='none';$('#addAutoRule').style.display=autoEnabled?'block':'none';}else{$('#autoFields').style.display=autoEnabled?'block':'none';$('#addAutoRule').style.display='none';}$('#autoRuleList').style.display=autoEnabled?'grid':'none';$('#autoStartValue').textContent=`${faDigits($('#autoStartTemp').value)}°`;$('#autoStopValue').textContent=`${faDigits($('#autoStopTemp').value)}°`;if(!autoEnabled){$('#autoSaved').textContent=uiMessage('کولر هوشمند خاموش است.','Smart cooler is off.');}else if(active&&!editingAutoRuleId){$('#autoSaved').textContent=uiMessage(`سیستم هوشمند روشن است؛ تنظیم فعال: روشن در ${faDigits(active.start)}° و خاموش در ${faDigits(active.stop)}°.`,`Smart cooling is on. Active rule: turn on at ${active.start}° and turn off at ${active.stop}°.`);}else{$('#autoSaved').textContent=uiMessage('دمای روشن و خاموش شدن را انتخاب و ذخیره کنید.','Choose and save the on/off temperatures.');}renderAutoRules();}
async function evaluateAutoCooling(){
 if(!autoEnabled||!window.SmartHomeESP||window.SmartHomeESP.isConnected?.())return;
 const sampleAt=Number(localStorage.getItem('sh_ambient_temp_at')||0),sample=Number(localStorage.getItem('sh_ambient_temp'));
 if(!Number.isFinite(sample)||!sampleAt||Date.now()-sampleAt>15000){$('#autoSaved').textContent='تنظیم ذخیره است؛ برای تصمیم‌گیری دمایی، سنسور باید دوباره به گوشی داده معتبر بدهد.';return;}
 const rule=getActiveAutoRule()||currentAutoValues();let next=null;
 if(sample>=Number(rule.start)&&coolingMode==='off')next=rule.mode||'slow';else if(sample<=Number(rule.stop)&&coolingMode!=='off')next='off';
 if(next){const accepted=await window.SmartHomeESP.command('set_cooling',{mode:next,manual:false});if(accepted)setCooling(next);else $('#autoSaved').textContent='فرمان کولر هوشمند از دستگاه تأیید نشد؛ وضعیت واقعی حفظ شد.';}
}
$('#homeAutoCoolingBtn').addEventListener('click',()=>$('#autoToggle').click());
$('#autoToggle').addEventListener('click',async()=>{autoEnabled=!autoEnabled;if(autoEnabled&&!getActiveAutoRule()){$('#autoFields').style.display='block';editingAutoRuleId=null;}else if(!autoEnabled){editingAutoRuleId=null;$('#autoFields').style.display='none';}const saved=await persistAuto();renderAuto();if(saved)evaluateAutoCooling();else $('#autoSaved').textContent='ذخیره تنظیمات هوشمند روی دستگاه تأیید نشد.';});
$('#autoStartTemp').addEventListener('input',()=>{let start=Number($('#autoStartTemp').value),stop=Number($('#autoStopTemp').value);if(start<=stop){stop=Math.max(15,start-1);$('#autoStopTemp').value=stop}$('#autoStartValue').textContent=`${faDigits($('#autoStartTemp').value)}°`;$('#autoStopValue').textContent=`${faDigits($('#autoStopTemp').value)}°`;});
$('#autoStopTemp').addEventListener('input',()=>{let start=Number($('#autoStartTemp').value),stop=Number($('#autoStopTemp').value);if(stop>=start){start=Math.min(35,stop+1);$('#autoStartTemp').value=start}$('#autoStartValue').textContent=`${faDigits($('#autoStartTemp').value)}°`;$('#autoStopValue').textContent=`${faDigits($('#autoStopTemp').value)}°`;});
$('#autoMode').addEventListener('change',()=>{});
$('#saveAutoRule').addEventListener('click',async()=>{const vals=currentAutoValues();if(vals.start<=vals.stop){$('#autoSaved').textContent=uiMessage('دمای روشن شدن باید بیشتر از دمای خاموش شدن باشد.','The turn-on temperature must be higher than the turn-off temperature.');return;}if(editingAutoRuleId!==null){const idx=autoRules.findIndex(r=>String(r.id)===String(editingAutoRuleId));if(idx>=0)autoRules[idx]={...autoRules[idx],...vals};else autoRules.push({id:Date.now(),...vals});activeAutoRuleId=idx>=0?autoRules[idx].id:autoRules[autoRules.length-1].id;}else{const rule={id:Date.now(),...vals};autoRules.push(rule);activeAutoRuleId=rule.id;}editingAutoRuleId=null;$('#autoFields').style.display='none';$('#saveAutoRule').textContent=uiMessage('ذخیره تنظیم دما','Save Temperature Rule');const saved=await persistAuto();renderAuto();if(saved)evaluateAutoCooling();else $('#autoSaved').textContent='ذخیره تنظیمات هوشمند روی دستگاه تأیید نشد.';});
$('#cancelAutoEdit').addEventListener('click',()=>{editingAutoRuleId=null;const active=getActiveAutoRule();if(active)applyAutoRule(active);$('#autoFields').style.display='none';$('#saveAutoRule').textContent=uiMessage('ذخیره تنظیم دما','Save Temperature Rule');renderAuto();});
$('#addAutoRule').addEventListener('click',()=>{editingAutoRuleId=null;const active=getActiveAutoRule();if(active)applyAutoRule(active);$('#autoFields').style.display='block';$('#saveAutoRule').textContent=uiMessage('ذخیره تنظیم دما','Save Temperature Rule');$('#autoSaved').textContent=uiMessage('تنظیم دمای جدید را انتخاب کنید.','Choose a new temperature rule.');});
renderAuto();

// v6.23 customization: three skins, Persian/English UI, and creator contact.
const uiTranslations = {"در حالت اتصال، دستگاه برنامه را مستقل اجرا می‌کند؛ در حالت محلی، اجرای برنامه فقط تا وقتی صفحه گوشی باز است ادامه دارد.":"After being saved on the device, the schedule runs without the phone; after a power loss it waits for the phone to sync the clock.","خانه هوشمند":"Smart Home","دسترسی سریع":"Quick Access","روشنایی":"Lighting","سرمایشی":"Cooling","سرمایش":"Cooling","سناریوها":"Scenarios","تنظیمات":"Settings","تنظیمات کولر":"Cooler Settings","۵ ماژول گیرنده؛ ماژول اول دو خروجی و چهار ماژول بعدی تک‌خروجی":"Five receiver modules: first has two channels; the remaining four are single-channel","چراغ‌های خانه":"Home Lights","۰ از ۶ روشن":"0 of 6 on","تایمر معکوس چراغ":"Light Countdown Timer","انتخاب چراغ":"Select Light","چراغ پذیرایی":"Living Room Light","چراغ آشپزخانه":"Kitchen Light","چراغ اتاق":"Bedroom Light","چراغ حیاط":"Yard Light","ساعت":"Hours","دقیقه":"Minutes","شروع تایمر خاموشی":"Start Off Timer","لغو تایمر":"Cancel Timer","تایمرهای فعال":"Active Timers","هنوز تایمر فعالی تنظیم نشده است.":"No active timers have been set.","برنامه هفتگی روشنایی":"Weekly Lighting Schedule","این برنامه برای کدام چراغ است؟":"Which light is this schedule for?","زمان روشن‌شدن":"Turn-on time","زمان خاموش‌شدن":"Turn-off time","روزهای تکرار برنامه":"Repeat days","ذخیره برنامه هفتگی":"Save Weekly Schedule","برنامه‌های ذخیره‌شده":"Saved Schedules","هنوز برنامه‌ای ذخیره نشده است.":"No schedules have been saved yet.","انتخاب حالت و زمان کارکرد":"Choose operating mode and duration","کولر هوشمند":"Smart Cooler","روشن یا خاموش کردن کنترل خودکار بر اساس دما":"Enable or disable automatic temperature control","دمای روشن شدن کولر":"Cooling On Temperature","دمای خاموش شدن کولر":"Cooling Off Temperature","حالت کولر هنگام روشن شدن":"Cooling Mode When On","کند":"Low","تند":"High","با رسیدن دما به حد بالا کولر روشن و با رسیدن به حد پایین خاموش می‌شود.":"The cooler turns on at the upper temperature and off at the lower temperature.","ذخیره تنظیم دما":"Save Temperature Setting","انصراف":"Cancel","کولر هوشمند خاموش است.":"Smart cooler is off.","＋ افزودن تنظیم دمای جدید":"+ Add Temperature Rule","دمای معتدل":"Comfort Temperature","حالت کولر":"Cooling Mode","خاموش":"Off","کولر خاموش است":"Cooler is off","تایمر خاموشی":"Off Timer","شروع تایمر":"Start Timer","لغو":"Cancel","تایمر تکرارشونده کولر":"Repeating Cooling Timer","مدت روشن و خاموش بودن را جداگانه تنظیم کنید؛ چرخه تا زمان لغو، تکرار می‌شود.":"Set on and off durations separately. The cycle repeats until cancelled.","مدت روشن بودن ـ ساعت":"On duration — hours","مدت روشن بودن ـ دقیقه":"On duration — minutes","مدت خاموش بودن ـ ساعت":"Off duration — hours","مدت خاموش بودن ـ دقیقه":"Off duration — minutes","شروع تکرار":"Start Repeating Cycle","لغو تکرار":"Stop Repeating Cycle","برنامه هفتگی کولر":"Weekly Cooling Schedule","زمان شروع":"Start time","زمان پایان":"End time","ذخیره برنامه":"Save Schedule","با یک لمس، وضعیت دلخواه چراغ‌ها و کولر را اجرا کنید":"Apply your preferred light and cooler settings with one tap","سناریوهای ذخیره‌شده":"Saved Scenarios","قابل ویرایش":"Editable","با اجرای سناریو، تایمرها، برنامه‌های هفتگی و تنظیمات کولر هوشمند حذف نمی‌شوند؛ اجرای آن‌ها هنگام فعال بودن سناریو موقتاً متوقف می‌شود و پس از غیرفعال‌سازی ادامه پیدا می‌کند.":"A scenario temporarily controls the lights and cooler. Countdown timers, weekly schedules and smart-cooler settings are preserved and resume after the scenario is disabled.","ساخت سناریوی دلخواه":"Create a Custom Scenario","＋ سناریوی جدید":"+ New Scenario","نام سناریو":"Scenario Name","وضعیت هر چراغ":"Each Light Status","وضعیت کولر هنگام اجرا":"Cooler Status When Run","بدون تغییر در وضعیت فعلی":"Keep Current Status","روشن ـ دور کند":"On — Low","روشن ـ دور تند":"On — High","▣ ذخیره سناریو":"▣ Save Scenario","انصراف از ویرایش":"Cancel Editing","تنظیمات اتصال دستگاه":"Device Connection Settings","اتصال شبکه":"Network Connection","روش اتصال":"Connection Method","شبکه خود دستگاه":"Device Access Point","وای‌فای خانه":"Home Wi-Fi","نام شبکه وای‌فای":"Wi-Fi Network Name","رمز وای‌فای":"Wi-Fi Password","رمز شبکه":"Network Password","ذخیره تنظیمات":"Save Settings","ظاهر و زبان":"Appearance & Language","رنگ رابط کاربری":"Color Theme","ذغالی و طلایی":"Neon Black","آبی نفتی و سفید":"Ocean Blue","بنفش دودی و یاسی":"Luxury Violet","قهوه‌ای و مسی":"Fire Amber","سبز جنگلی و شامپاینی":"Emerald","سرمه‌ای و طلایی":"Navy & Gold","زبان برنامه":"App Language","فارسی":"Persian","ظاهر و زبان برنامه در مرورگر ذخیره می‌شوند؛ نام چراغ‌ها، کنترل‌ها، تایمرها، تقویم و سناریوها پس از تأیید روی حافظه دستگاه ذخیره می‌شوند.":"Light names and settings on this page are stored in this browser.","سازنده":"Developer","شماره تماس سازنده":"Developer Phone","خانه":"Home","بازگشت":"Back","خانه هوشمند · رابط کاربری محلی":"Smart Home · Local Interface","تغییر نام":"Rename","ذخیره":"Save","حذف":"Delete","ویرایش":"Edit","ثبت":"Apply","افزودن":"Add","وضعیت":"Status","دمای محیط":"Ambient Temperature","نام چراغ":"Light Name","نام جدید چراغ را وارد کنید":"Enter a new light name","دوشنبه":"Monday","سه‌شنبه":"Tuesday","چهارشنبه":"Wednesday","پنجشنبه":"Thursday","جمعه":"Friday","شنبه":"Saturday","یکشنبه":"Sunday","از صفحه خانه هوشمند خارج شوید؟":"Exit the Smart Home page?","برای خروج، برگه مرورگر را ببندید.":"To exit, close the browser tab.","ذخیره تنظیمات در این مرورگر انجام شد.":"Settings saved in this browser.","تنظیمات در این مرورگر ذخیره شد.":"Settings saved in this browser.","دمای روشن شدن باید بیشتر از دمای خاموش شدن باشد.":"The turn-on temperature must be higher than the turn-off temperature.","تنظیم دمای جدید را انتخاب کنید.":"Choose a new temperature setting.","هنوز سناریویی ذخیره نشده است.":"No scenarios have been saved yet.","هنوز تنظیم دمای ذخیره‌شده‌ای وجود ندارد.":"No saved temperature settings yet.","فعال‌سازی این تنظیم":"Enable this rule","تنظیم دمای سرمایش":"Cooling Temperature Rule","تنظیم دمای جدید":"New Temperature Rule","روشن شدن کولر:":"Cooler turns on:","خاموش شدن کولر:":"Cooler turns off:","حالت کولر:":"Cooling mode:","فعال تنظیم هوشمند":"Smart rule active","تنظیم فعال هوشمند":"Active Smart Rule","زمان باقی‌مانده:":"Time remaining:","با پایان زمان، این چراغ خاموش می‌شود.":"This light will turn off when the timer ends.","لغو این تایمر":"Cancel this timer","شروع سرمایش:":"Cooling starts:","پایان سرمایش:":"Cooling ends:","روزهای اجرا:":"Active days:","روزهای برنامه:":"Scheduled days:","هیچ روزی انتخاب نشده":"No days selected","وضعیت چراغ‌ها بدون تغییر":"Lights unchanged","پیش‌فرض":"Default","بدون تغییر":"Unchanged","▶ اجرای سناریو":"▶ Run Scenario","از ۶ روشن":"of 6 on","نام شبکه":"Network name","رمز":"Password","AI فعال":"AI Active","چراغ":"Light","روشن شدن:":"Turns on:","خاموش شدن:":"Turns off:","انتخاب":"Select","حالت":"Mode","زمان":"Time","روشن یا خاموش":"On or Off","تنظیم جدید":"New Setting","چراغ‌ها":"Lights","تنظیمات ذخیره شد":"Settings saved","خطا":"Error","موفق":"Success"};
Object.assign(uiTranslations, {"در حالت اتصال، دستگاه برنامه را مستقل اجرا می‌کند؛ در حالت محلی، اجرای برنامه فقط تا وقتی صفحه گوشی باز است ادامه دارد.":"Schedules run while this page is open; autonomous operation with the page closed requires matching device firmware.","دمای نمایشی":"Demo temperature",
"ذخیره تغییرات برنامه":"Save Schedule Changes","ذخیره تغییرات":"Save Changes","ذخیره تغییرات برنامه هفتگی":"Save Weekly Schedule Changes","برنامه انتخاب‌شده برای ویرایش آماده است.":"The selected schedule is ready to edit.","برنامه انتخاب‌شده حذف شد.":"The selected schedule was deleted.","برنامه هفتگی کولر":"Weekly Cooling Schedule","شروع سرمایش":"Cooling starts","پایان سرمایش":"Cooling ends","روزهای اجرا":"Active days","روزهای برنامه":"Scheduled days","هیچ روزی انتخاب نشده":"No days selected","روزهای تکرار برنامه":"Repeat days","روزهای هفته":"Days of the week","ذخیره برنامه هفتگی":"Save Weekly Schedule","ذخیره برنامه":"Save Schedule","برنامه‌های ذخیره‌شده":"Saved Schedules","برنامه هفتگی روشنایی":"Weekly Lighting Schedule","برنامه هفتگی":"Weekly Schedule","ذخیره تنظیمات":"Save Settings","ذخیره تنظیم دما":"Save Temperature Settings","ذخیره سناریو":"Save Scenario","ذخیره تغییرات برنامه":"Save Schedule Changes","تاریخ":"Date","روز":"Day","امروز":"Today","ساعت":"Hours","دقیقه":"Minutes","نام جدید برای":"New name for","نام چراغ نمی‌تواند خالی باشد.":"Light name cannot be empty.","تایمر لغو شد":"Timer cancelled","لغو شد":"Cancelled","روشن":"On","خاموش":"Off","فعال":"Active","غیرفعال":"Inactive","فعال‌سازی":"Enable","غیرفعال‌سازی":"Disable","ذخیره شد":"Saved","ذخیره نشد":"Not saved","انتخاب کنید":"Select","انتخاب شد":"Selected","برای":"for","هنوز":"No","وجود ندارد":"does not exist","وجود ندارد.":"does not exist.","وجود دارد":"exists","تنظیم":"Setting","تنظیمات":"Settings","برنامه":"Schedule","هفتگی":"Weekly","ذخیره":"Save","ذخیره‌شده":"Saved","ذخیره‌شده‌ای":"saved","روزهای":"Days","روزهای اجرا":"Active days","روزهای برنامه":"Scheduled days","تکرار":"Repeat","تکراری":"Repeating","زمان":"Time","شروع":"Start","پایان":"End","ویرایش":"Edit","حذف":"Delete","افزودن":"Add","لغو":"Cancel","انصراف":"Cancel","تغییر":"Change","نام":"Name","چراغ":"Light","چراغ‌ها":"Lights","کولر":"Cooler","سرمایش":"Cooling","روشنایی":"Lighting","حالت":"Mode","دمای":"Temperature","دمای محیط":"Ambient temperature","محیط":"Ambient","بالا":"High","پایین":"Low","بیشتر":"higher","کمتر":"lower","باید":"must","است":"is","شد":"was","شدن":"to","می‌شود":"will be","می‌شود.":"will be.","می‌کند":"does","می‌کنند":"do","شده":"done","شده است":"has been done","فعال است":"is active","خاموش است":"is off","روشن است":"is on","انتخاب‌شده":"selected","کدام":"which","این":"this","آن":"that","هر":"each","همه":"all","با":"with","بدون":"without","از":"of","تا":"until","در":"in","و":"and","یا":"or","به":"to","را":"","کنید":"please","کنید.":"please.","کن":"","جدید":"New","قدیمی":"Old","شماره":"Number","شبکه":"Network","رمز":"Password","اتصال":"Connection","خود":"Own","دستگاه":"Device","خانه":"Home","وای‌فای":"Wi-Fi","ظاهر":"Appearance","زبان":"Language","فارسی":"Persian","انگلیسی":"English","نسخه":"Version","سازنده":"Developer","شماره تماس سازنده":"Developer phone number","خروج":"Exit","صفحه":"Page","برگه":"Tab","مرورگر":"Browser","ببندید":"close","وضعیت":"Status","فعلی":"Current","دلخواه":"Preferred","مستقل":"Independent","قابل":"Can be","ویرایش‌پذیر":"Editable","ساعت کارکرد":"Operating time","مدت":"Duration","روشن بودن":"On duration","خاموش بودن":"Off duration","تغییرات":"Changes","در حال":"Currently","آماده":"Ready","باز شد":"opened","حذف شد":"deleted","ذخیره شد":"saved","تنظیم شد":"set","سیستم":"System","هوشمند":"Smart","کولر هوشمند":"Smart cooler","چراغ پذیرایی":"Living Room Light","چراغ آشپزخانه":"Kitchen Light","چراغ اتاق":"Bedroom Light","چراغ حیاط":"Yard Light","شنبه":"Saturday","یکشنبه":"Sunday","دوشنبه":"Monday","سه‌شنبه":"Tuesday","چهارشنبه":"Wednesday","پنجشنبه":"Thursday","جمعه":"Friday","دمای پایین":"Low temperature","دمای خنک":"Cool temperature","دمای معتدل":"Comfortable temperature","دمای گرم":"Warm temperature","دمای بالا":"High temperature","کولر هوشمند خاموش است.":"Smart cooler is off.","تنظیم دمای جدید را انتخاب کنید.":"Choose a new temperature setting.","دمای روشن شدن باید بیشتر از دمای خاموش شدن باشد.":"The turn-on temperature must be higher than the turn-off temperature.","نام جدید چراغ را وارد کنید":"Enter a new light name","نام جدید برای":"New name for","از صفحه خانه هوشمند خارج شوید؟":"Exit the Smart Home page?","برای خروج، برگه مرورگر را ببندید.":"To exit, close the browser tab."
});
Object.assign(uiTranslations, {"با اجرای سناریو، تایمرها، برنامه‌های هفتگی و تنظیمات کولر هوشمند حذف نمی‌شوند؛ اجرای آن‌ها هنگام فعال بودن سناریو موقتاً متوقف می‌شود و پس از غیرفعال‌سازی ادامه پیدا می‌کند.":"A scenario temporarily controls the lights and cooler. Countdown timers, weekly schedules and smart-cooler settings are preserved and resume after the scenario is disabled.","بخش\u200cهای اصلی": "Main Sections", "تنظیمات سیستم": "System Settings", "خانه هوشمند دلتا": "DELTA SMART HOME", "کنترل کولر": "Cooler Controls", "روشنایی": "Lighting", "متن گفتار:": "Speech:", "فرمان صوتی هوشمند": "Smart Voice Control", "میکروفن غیرفعال است": "Microphone is off", "مدل گفتار پس از دانلود در حافظه گوشی ذخیره می\u200cشود.": "The speech model is saved on your phone after download.", "افزودن به صفحه اصلی": "Add to Home Screen", "فعال\u200cسازی میکروفن": "Enable Microphone", "فرمان\u200cهای چراغ\u200cها، کولر و سناریوها پس از فعال\u200cسازی قابل استفاده\u200cاند.": "Light, cooler, and scenario commands are available after activation.", "راهنمای قسمت صوتی": "Voice Control Guide", "پس از فعال\u200cکردن میکروفن، فرمان\u200cها را واضح و با نام چراغ یا سناریو بگویید.": "After enabling the microphone, speak clearly and include the light or scenario name.", "چراغ\u200cها": "Lights", "• چراغ پذیرایی روشن / خاموش": "• Living room light on / off", "• چراغ آشپزخانه روشن / خاموش": "• Kitchen light on / off", "• چراغ اتاق روشن / خاموش": "• Bedroom light on / off", "• چراغ حیاط روشن / خاموش": "• Yard light on / off", "• همه چراغ\u200cها روشن / خاموش": "• All lights on / off", "کولر": "Cooler", "• کولر روشن یا کولر خاموش": "• Cooler on / cooler off", "• کولر دور کند / کولر دور تند": "• Cooler low / high", "سناریوها": "Scenarios", "• حالت شب فعال (سناریو را اجرا می\u200cکند)": "• Activate night mode (runs the scenario)", "• حالت شب غیرفعال (وضعیت قبلی چراغ\u200cها و کولرِ تحت کنترل سناریو را برمی\u200cگرداند)": "• Deactivate night mode (restores the previous states controlled by the scenario)", "فرمان\u200cهای هر سناریوی ذخیره\u200cشده در همین بخش نمایش داده می\u200cشود.": "Commands for each saved scenario appear here.", "تایمرها": "Timers", "• چراغ پذیرایی تایمر ۱۰ دقیقه": "• Living room light timer 10 minutes", "• کولر تایمر ۳۰ دقیقه": "• Cooler timer 30 minutes", "کولر هوشمند": "Smart Cooler", "• کولر هوشمند فعال / غیرفعال": "• Smart cooler enable / disable", "• تنظیم دمای روشن و خاموش شدن را از بخش تنظیمات انجام دهید.": "• Set the on/off temperatures in Settings.", "ظاهر و زبان": "Appearance & Language", "رنگ رابط کاربری": "Interface Theme", "ذغالی و طلایی": "Neon Black", "آبی نفتی و سفید": "Ocean Blue", "بنفش دودی و یاسی": "Luxury Violet", "قهوه‌ای و مسی": "Fire Amber", "سبز جنگلی و شامپاینی": "Emerald", "سرمه\u200cای طلایی": "Navy & Gold", "زبان برنامه": "App Language", "فارسی": "Persian", "نام چراغ\u200cها و گزینه\u200cهای این صفحه در همین مرورگر نگهداری می\u200cشوند.": "Light names and settings are stored in this browser.", "سازنده": "Developer", "شماره تماس سازنده": "Developer Phone", "خانه": "Home", "بازگشت": "Back", "خانه هوشمند · رابط کاربری محلی": "Smart Home · Local Interface", "خاموش": "Off", "کند": "Low", "تند": "High", "دسترسی سریع": "Main Sections", "تنظیمات": "Settings", "تنظیمات روشنایی": "Lighting Settings", "تنظیمات سرمایش": "Cooling Settings", "کولر خاموش": "Cooler Off", "۰ از ۶ روشن": "0 of 6 on", "کنترل مستقل شش کلید روشنایی": "Independent control of six light switches", "چراغ\u200cهای خانه": "Home Lights", "تایمر معکوس چراغ": "Light Countdown Timer", "انتخاب چراغ": "Select Light", "چراغ پذیرایی": "Living Room Light", "چراغ آشپزخانه": "Kitchen Light", "چراغ اتاق": "Bedroom Light", "چراغ حیاط": "Yard Light", "شروع تایمر خاموشی": "Start Off Timer", "لغو تایمر": "Cancel Timer", "تایمرهای فعال": "Active Timers", "هنوز تایمر فعالی تنظیم نشده است.": "No active timers have been set.", "برنامه هفتگی روشنایی": "Weekly Lighting Schedule", "برنامه ذخیره می\u200cشود؛ برای اجرای خودکار، دستگاه باید در دسترس باشد.": "Schedules are saved; the device must be available for automatic execution.", "این برنامه برای کدام چراغ است؟": "Which light is this schedule for?", "زمان روشن\u200cشدن": "Turn-on time", "زمان خاموش\u200cشدن": "Turn-off time", "روزهای تکرار برنامه": "Repeat days", "ذخیره برنامه هفتگی": "Save Weekly Schedule", "برنامه\u200cهای ذخیره\u200cشده": "Saved Schedules", "هنوز برنامه\u200cای ذخیره نشده است.": "No schedules have been saved yet.", "انتخاب حالت و زمان کارکرد": "Choose operating mode and duration", "روشن یا خاموش کردن کنترل خودکار بر اساس دما": "Enable or disable automatic temperature control", "دمای روشن شدن کولر": "Cooler turn-on temperature", "دمای خاموش شدن کولر": "Cooler turn-off temperature", "حالت کولر هنگام روشن شدن": "Cooler mode when on", "با رسیدن دما به حد بالا کولر روشن و با رسیدن به حد پایین خاموش می\u200cشود.": "The cooler turns on at the upper temperature and off at the lower temperature.", "ذخیره تنظیم دما": "Save Temperature Settings", "انصراف": "Cancel", "کولر هوشمند خاموش است.": "Smart cooler is off.", "＋ افزودن تنظیم دمای جدید": "+ Add Temperature Rule", "دمای محیط": "Ambient Temperature", "دمای نمایشی": "Displayed Temperature", "دمای معتدل": "Comfort Temperature", "حالت کولر": "Cooler Mode", "تایمر خاموشی": "Off Timer", "شروع تایمر": "Start Timer", "تایمر تکرارشونده کولر": "Repeating Cooler Timer", "مدت روشن و خاموش بودن را جداگانه تنظیم کنید؛ چرخه تا زمان لغو، تکرار می\u200cشود.": "Set on and off durations separately; the cycle repeats until cancelled.", "مدت روشن بودن ـ ساعت": "On duration — hours", "مدت روشن بودن ـ دقیقه": "On duration — minutes", "مدت خاموش بودن ـ ساعت": "Off duration — hours", "مدت خاموش بودن ـ دقیقه": "Off duration — minutes", "شروع تکرار": "Start Repeating Cycle", "لغو تکرار": "Stop Repeating Cycle", "برنامه هفتگی کولر": "Weekly Cooler Schedule", "زمان شروع": "Start time", "زمان پایان": "End time", "ذخیره برنامه": "Save Schedule", "با یک لمس، وضعیت دلخواه چراغ\u200cها و کولر را اجرا کنید": "Apply your preferred light and cooler settings with one tap", "سناریوهای ذخیره\u200cشده": "Saved Scenarios", "قابل ویرایش": "Editable", "اجرای سناریو فقط وضعیت چراغ\u200cها و کولر را تغییر می\u200cدهد؛ برنامه\u200cهای هفتگی و تایمرهای از قبل تنظیم\u200cشده حذف نمی\u200cشوند.": "A scenario temporarily controls the lights and cooler. Countdown timers, weekly schedules and smart-cooler settings are preserved and resume after the scenario is disabled.", "ساخت سناریوی دلخواه": "Create a Custom Scenario", "＋ سناریوی جدید": "+ New Scenario", "نام سناریو": "Scenario Name", "وضعیت هر چراغ": "Each Light Status", "وضعیت کولر هنگام اجرا": "Cooler Status When Run", "بدون تغییر در وضعیت فعلی": "Keep Current Status", "روشن ـ دور کند": "On — Low", "روشن ـ دور تند": "On — High", "▣ ذخیره سناریو": "▣ Save Scenario", "انصراف از ویرایش": "Cancel Editing", "تنظیمات اتصال دستگاه": "Device Connection Settings", "اتصال شبکه": "Network Connection", "روش اتصال": "Connection Method", "شبکه خود دستگاه": "Device Access Point", "وای\u200cفای خانه": "Home Wi-Fi", "نام شبکه وای\u200cفای": "Wi-Fi Network Name", "رمز وای\u200cفای": "Wi-Fi Password", "ذخیره تنظیمات": "Save Settings", "میکروفن فعال است": "Microphone is on", "در حال اتصال": "Connecting", "متن گفتار: —": "Speech: —", "از صفحه خانه هوشمند خارج شوید؟": "Exit the Smart Home page?", "برای خروج، برگه مرورگر را ببندید.": "To exit, close the browser tab."});
Object.assign(uiTranslations,{"پوسته برنامه":"App Layout","۱. امضای دلتا | لوکس":"1. Delta Classic","۳. کنترل‌سنتر دیجیتال":"3. Futuristic","۴. گلس | شیشه‌ای":"4. Glass","تم رنگی":"Color Theme","چیدمان متعادل با کلیدهای استاندارد و کارت‌های اصلی":"Balanced layout with standard controls and main cards","فضای خلوت، خطوط ساده، کارت‌های تخت و کلیدهای باریک‌تر":"Clean spacing, simple lines, flat cards and slimmer controls","کارت‌های زاویه‌دار، قاب‌های درخشان و آیکون‌های برجسته":"Angular cards, glowing frames and bold icons","کارت‌های شفاف و لایه‌ای با کلیدهای گرد و نرم":"Layered translucent cards with soft rounded controls","چیدمان فشرده، کلیدهای کوچک‌تر و نمایش اطلاعات بیشتر در صفحه":"Compact layout, smaller controls and more information on screen","پوسته، اندازه و شکل کلیدها، کارت‌ها، آیکون‌ها و نمایش لوگو را تغییر می‌دهد؛ تم رنگی مستقل است و انتخاب شما پس از بستن برنامه باقی می‌ماند.":"The layout changes control size and shape, cards, icons and logo presentation. It is independent from the color theme and your choice is saved."});
Object.assign(uiTranslations,{"هر پوسته طراحی و شیوه نمایش متفاوتی دارد؛ انتخاب شما ذخیره می‌شود.":"Each layout changes the arrangement, control sizes, card shapes and visual style.","کلاسیک دلتا":"Delta Classic","آینده‌نگر":"Futuristic","شیشه‌ای":"Glass","لوکس و متعادل":"Elegant and balanced","خلوت و ظریف":"Clean and refined","دیجیتال و جسور":"Digital and bold","شفاف و لایه‌ای":"Transparent and layered","کارآمد و جمع‌وجور":"Efficient and compact"});
uiTranslations["ظاهر و زبان برنامه در مرورگر ذخیره می‌شوند؛ نام چراغ‌ها، کنترل‌ها، تایمرها، تقویم و سناریوها پس از تأیید روی حافظه دستگاه ذخیره می‌شوند."]="The theme and language are stored in this browser; light names, controls, timers, schedules and scenarios are saved on the device after confirmation.";
const translationKeys = Object.keys(uiTranslations).sort((a,b)=>b.length-a.length);
function translateString(value){
 let out=String(value);
 // Translate complete phrases first. This prevents short Persian particles from
 // being removed/replaced inside unrelated words (for example "را" or "کن").
 const phraseKeys=translationKeys.filter(k=>/[\s\u200c]/.test(k));
 for(const fa of phraseKeys){if(out.includes(fa))out=out.split(fa).join(uiTranslations[fa]);}
 const skipUnsafe=new Set(['و','در','را','به','از','تا','با','یا','کن','شد','بر','که']);
 const wordKeys=translationKeys.filter(k=>!/[\s\u200c]/.test(k)&&!skipUnsafe.has(k)).sort((a,b)=>b.length-a.length);
 for(const fa of wordKeys){
   // Match whole Persian words only; never translate a substring of another word.
   const escaped=fa.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
   const re=new RegExp('(^|[^\u0600-\u06FF\u200c])('+escaped+')(?=$|[^\u0600-\u06FF\u200c])','g');
   out=out.replace(re,(_,before,word)=>before+uiTranslations[fa]);
 }
 // Convert both Persian and Arabic-Indic numerals to Western numerals.
 return out.replace(/[۰-۹٠-٩]/g,d=>{const p='۰۱۲۳۴۵۶۷۸۹'.indexOf(d);return String(p>=0?p:'٠١٢٣٤٥٦٧٨٩'.indexOf(d));});
}
function translateUiText(root=document.body){
 if(currentUiLanguage!=='en')return;
 const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
 const nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
 for(const n of nodes){if(n.__shOriginalText===undefined)n.__shOriginalText=n.nodeValue;const original=n.nodeValue;if(!original.trim())continue;const translated=translateString(original);if(translated!==original)n.nodeValue=translated;}
 const elements=[];
 if(root.nodeType===Node.ELEMENT_NODE)elements.push(root);
 if(root.querySelectorAll)elements.push(...root.querySelectorAll('[placeholder],[aria-label],[title],option'));
 for(const el of elements){
   for(const a of ['placeholder','aria-label','title']){const v=el.getAttribute?.(a);if(v){el.dataset['shOrig'+a.replace(/[^a-z]/gi,'')]=el.dataset['shOrig'+a.replace(/[^a-z]/gi,'')]??v;const t=translateString(v);if(t!==v)el.setAttribute(a,t);}}
   if(el.tagName==='OPTION'){if(el.dataset.shOrigOption===undefined)el.dataset.shOrigOption=el.textContent;const t=translateString(el.textContent);if(t!==el.textContent)el.textContent=t;}
 }
}
let currentUiLanguage='fa';
const updateClockFa=updateClock;
let languageObserver=null;
function restorePersianUi(){
 if(languageObserver){languageObserver.disconnect();languageObserver=null;}
 const walker=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);const nodes=[];
 while(walker.nextNode())nodes.push(walker.currentNode);
 for(const n of nodes){if(n.__shOriginalText!==undefined)n.nodeValue=n.__shOriginalText;}
 document.querySelectorAll('[data-sh-origplaceholder],[data-sh-origarialabel],[data-sh-origtitle],option[data-sh-orig-option]').forEach(el=>{
  for(const a of ['placeholder','aria-label','title']){const k='shOrig'+a.replace(/[^a-z]/gi,'');if(el.dataset[k]!==undefined)el.setAttribute(a,el.dataset[k]);}
  if(el.tagName==='OPTION'&&el.dataset.shOrigOption!==undefined)el.textContent=el.dataset.shOrigOption;
 });
}
function applyLanguage(lang){
 currentUiLanguage=lang==='en'?'en':'fa';
 document.documentElement.lang=currentUiLanguage;
 document.documentElement.dir=currentUiLanguage==='en'?'ltr':'rtl';
 document.documentElement.dataset.language=currentUiLanguage;
 document.title=currentUiLanguage==='en'?'DELTA SMART HOME | Version 227':'خانه هوشمند دلتا | نسخه ۲۲۷';
 if(currentUiLanguage==='fa'){
  restorePersianUi();
  updateClock=updateClockFa;
  if(typeof updateClock==='function')updateClock();
  const selector=document.getElementById('languageSelect');if(selector)selector.value='fa';
  return;
 }
 translateUiText();
 updateClock=function(){
  const d=new Date(),en=(localStorage.getItem('sh_language')||'fa')==='en';
  const locale=en?'en-GB':'fa-IR-u-ca-persian';
  $('#clock').textContent=d.toLocaleTimeString(en?'en-GB':'fa-IR',{hour:'2-digit',minute:'2-digit'});
  $('#dateText').textContent=d.toLocaleDateString(locale,{year:'numeric',month:'long',day:'numeric'});
  $('#dayText').textContent=d.toLocaleDateString(locale,{weekday:'long'});
 };
 updateClock();
 if(!languageObserver){languageObserver=new MutationObserver(records=>{for(const r of records){if(r.type==='childList'){r.addedNodes.forEach(n=>{if(n.nodeType===Node.ELEMENT_NODE)translateUiText(n);else if(n.nodeType===Node.TEXT_NODE){if(n.__shOriginalText===undefined)n.__shOriginalText=n.nodeValue;const t=translateString(n.nodeValue);if(t!==n.nodeValue)n.nodeValue=t;}});}else if(r.type==='characterData'){const n=r.target;if(n.__shOriginalText===undefined)n.__shOriginalText=n.nodeValue;const t=translateString(n.nodeValue);if(t!==n.nodeValue)n.nodeValue=t;}}});languageObserver.observe(document.body,{subtree:true,childList:true,characterData:true});}
}
try{
 const savedSkin=localStorage.getItem('sh_skin')||'neon';document.body.dataset.skin=savedSkin;$('#skinSelect').value=savedSkin;
 const shellDescriptions={classic:'فضای لوکس با زمینه زغالی، جزئیات برنجی و کارت‌های عمیق',futuristic:'داشبورد تکنولوژیک با شبکه وضعیت، خطوط نور و کنتراست بالا',glass:'سطوح شیشه‌ای نیمه‌شفاف روی پس‌زمینه گرادیانی آرام'};
 const savedShell=['classic','futuristic','glass'].includes(localStorage.getItem('sh_shell'))?localStorage.getItem('sh_shell'):'classic';
 function applyShell(v){if(!shellDescriptions[v])return;document.body.dataset.shell=v;$('#shellSelect').value=v;$('#shellDescription').textContent=translateString(shellDescriptions[v]);document.querySelectorAll('[data-shell-choice]').forEach(b=>{const active=b.dataset.shellChoice===v;b.classList.toggle('selected',active);b.setAttribute('aria-pressed',String(active));});try{localStorage.setItem('sh_shell',v)}catch{}}
 applyShell(savedShell);
 $('#shellSelect').addEventListener('change',e=>applyShell(e.target.value));
 $('#shellGallery').addEventListener('click',e=>{const b=e.target.closest('[data-shell-choice]');if(b)applyShell(b.dataset.shellChoice)});
  const savedLang=localStorage.getItem('sh_language')||'fa';$('#languageSelect').value=savedLang;
 $('#skinSelect').addEventListener('change',e=>{document.body.dataset.skin=e.target.value;try{localStorage.setItem('sh_skin',e.target.value)}catch{}});
 $('#languageSelect').addEventListener('change',e=>{const lang=e.target.value==='en'?'en':'fa';try{localStorage.setItem('sh_language',lang)}catch{};applyLanguage(lang)});
 if(savedLang==='en')applyLanguage('en');
}catch(e){console.warn('UI customization initialization',e)}


// Language changes are handled in-place by applyLanguage(); no page reload is required.


  // v62 voice base: raw Diba transcript, independent command extraction, unfiltered microphone input. Client-side HTML cannot conceal this logic; real protection belongs in ESP32 firmware/server.
  const voiceModelUrl='https://huggingface.co/Dibachain/Diba-STT/resolve/c244182debe853f83a00a03642830e7507a55d1d/browser/diba-stt-fa-small.tar.gz?download=true';
  let voiceModel=null,voiceRecognizer=null,voiceStream=null,voiceTrack=null,voiceContext=null,voiceSource=null,voiceAnalyser=null,voiceProcessor=null,voiceGain=null,voiceInputGain=null,voiceHighPass=null,voiceLowPass=null,voiceHumFilter=null,voiceCompressor=null,voiceMediaDestination=null,voiceRecordStream=null,voiceActive=false,voiceLoading=false,voiceStarting=false,voiceResumeGestureHandler=null,voicePendingLight=null,voiceLastFinal='',voiceLastFinalAt=0,voiceModelObjectUrl=null,voiceLastActionKey='',voiceLastActionAt=0,voiceRecentLightCommandAt=Array(8).fill(0),voiceRecentLightCommandState=Array(8).fill(null),voiceLastExecutedCommand='',voiceLastExecutedAt=0,voiceStatePollInFlight=false;
  const voiceTitle=document.getElementById('voiceStateTitle'),voiceDetail=document.getElementById('voiceStateDetail'),voiceToggle=document.getElementById('voiceToggle'),voiceStatus=document.getElementById('voiceCommandStatus'),voiceTranscript=document.getElementById('voiceTranscript'),installAppBtn=document.getElementById('installAppBtn');
  const voiceSay=(msg)=>{if(voiceStatus)voiceStatus.textContent=msg;};
  const voiceState=(title,detail)=>{if(voiceTitle)voiceTitle.textContent=title;if(voiceDetail)voiceDetail.textContent=detail;};
  function voiceNormalize(v){return String(v||'').toLowerCase().replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/[۰-۹٠-٩]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)>=0?'۰۱۲۳۴۵۶۷۸۹'.indexOf(d):'٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[ًٌٍَُِّْٰـ]/g,'').replace(/[،؛,.!?؟:]/g,' ').replace(/[\u200c\u200f\u200e]/g,' ').replace(/آ/g,'ا').replace(/\s+/g,' ').trim();}
  function voiceCompact(v){return voiceNormalize(v).replace(/\s/g,'');}
  // Scenario names are matched exactly after orthographic normalization; no fixed ASR word substitutions.
  function voiceScenarioCompact(v){return voiceCompact(v);}
  function voiceCommandNormalize(v){return voiceNormalize(v);}
  // تشخیص معنایی فعال/غیرفعال: «غیر» اولویت قطعی دارد تا وجود «فعال» در واژهٔ «غیرفعال» فرمان را برعکس نکند.
  function voiceToggleStateFromText(v){
    const n=voiceNormalize(v),c=voiceCompact(n),tokens=n.split(' ').filter(Boolean);
    const hasNegator=tokens.some(x=>x==='غیر'||x.startsWith('غیرفعال'));
    const disabled=/(^|\s)غیر\s*فعال(ه|ن|شد|کن|بشه|بشود|شود|سازی)?($|\s)/.test(n)||
      /غیرفعال(ه|ن|شد|کن|بشه|بشود|شود|سازی)?/.test(c)||
      /غیر.{0,3}(فعال|فرهاد)/.test(c)||/(^|\s)(غیر|غیرفعال)($|\s)/.test(n);
    if(disabled)return 'disable';
    const explicitEnabled=/(^|\s)فعال(ه|ن|شد|کن|بشه|بشود|شود|سازی)?($|\s)/.test(n)||
      /فعاله|فعالشد|فعالکن|فعالکنید|فعالکنه|فعالکنیم|فعالشه|فعالشود|فعالسیازی/.test(c)||
      tokens.some(x=>['فعال','فعاله','فعالند','فعالشد','فعالکن','فعالسازی'].includes(x));
    // خطای رایج دیبا: «فعال» در فرمانی مثل «حالت ورود فعال» ممکن است
    // «فرهاد» شنیده شود. فقط در بافت صریح حالت/سناریو/کولر هوشمند، فِ آغازین
    // را نشانهٔ فعال می‌گیریم؛ این قاعده روی گفتار عادی اعمال نمی‌شود.
    const contextCue=tokens.some(x=>['حالت','حالا','سناریو','هوشمند'].includes(x));
    // تنها خطای پرتکرار و مشخص «فرهاد» را در بافت فرمان فعال می‌پذیریم؛
    // هر واژه‌ای که با ف شروع شود به‌تنهایی فرمان فعال محسوب نمی‌شود.
    const fuzzyEnabled=contextCue&&tokens.some(x=>['فرهاد','فعال'].includes(x));
    return explicitEnabled||fuzzyEnabled?'enable':null;
  }
  // فقط واژه‌های مربوط به فرمان در رابط نمایش داده می‌شوند؛ گفتار عادی نه نمایش داده می‌شود و نه وارد پردازش فرمان.
  const voiceCommandWords=new Set(['چراغ','چراغه','لامپ','کلید','روشن','روش','رو','روو','کرد','کرده','شد','شن','خاموش','خامو','خام','خا','خموش','کولر','سرمایش','فن','شماره','اولی','دومی','سومی','چهارمی','پنجمی','شیش','تند','زیاد','بالا','کند','کم','همه','تمام','چهار','سناریو','اجرا','حالت','فعال','فعاله','فعالشد','فعالکن','فعالسازی','کن','غیرفعال','غیرفعاله','غیرفعالشد','غیرفعالکن','غیر','تایمر','دقیقه','دقیقه‌ای','ساعت','ثانیه','میکروفن','خاموشی','غیرفعال','قطع','یک','یه','اولی','دومی','سومی','چهارمی','شماره','دو','سه','چهار','پنج','شش','هفت','هشت','نه','ده','یازده','دوازده','بیست','سی','چهل','پنجاه','هوشمند','سرمایش','کولر','اتاق','اطاق','اتاغ','اوتاق','اتاقی','شب']);
  function voiceCommandOnly(t){const tokens=voiceNormalize(t).split(' ').filter(Boolean),keep=new Set();
    tokens.forEach(x=>{if(voiceCommandWords.has(x)||/^[0-9۰-۹٠-٩]+$/.test(x))keep.add(x);});
    voiceLightNameCache.forEach(entry=>entry.full.forEach(n=>tokens.forEach(x=>{if(voiceTokenMatch(x,n)>=.72)keep.add(x);} )));
    (scenarios||[]).forEach(sc=>voiceNormalize(sc.name).split(' ').filter(Boolean).forEach(n=>tokens.forEach(x=>{if(voiceTokenMatch(x,n)>=.60)keep.add(x);} )));
    return tokens.filter(x=>keep.has(x)).join(' ');
  }
  function voiceHasCommandCue(t){const n=voiceNormalize(t),c=voiceCompact(n);if(!n)return false;
    if(voiceFindLight(n)!==null||/کولر|سرمایش|فن|همه چراغ|تمام چراغ|هر چهار چراغ|همه لامپ|همه لامپ‌ها|تمام لامپ‌ها|همه چراغ‌ها|تایمر|میکروفن خاموش|غیرفعال کن|قطع میکروفن/.test(n))return true;
    const sceneCue=/(فعال|غیرفعال|غیر\s*فعال|اجرا|اجراش|حالت|حالا|سناریو|بزن|برو|روشن کن)/.test(n);
    if(sceneCue&&(scenarios||[]).some(sc=>voiceScenarioMatches(sc.name,n)||(String(sc.id)==='night'&&/(^|\s)شب($|\s)/.test(n))))return true;
    return voicePendingLight!==null&&/(روشن|روش|روو?|خاموش|خامو|خام|خا|خموش|کرد|شد)/.test(n);
  }
  function voiceLev(a,b){const d=Array.from({length:a.length+1},(_,i)=>[i,...Array(b.length).fill(0)]);for(let j=1;j<=b.length;j++)d[0][j]=j;for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++)d[i][j]=Math.min(d[i-1][j]+1,d[i][j-1]+1,d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));return d[a.length][b.length];}
  const voiceFiller=new Set(['شماره','عدد','چراغ','چراغه','لامپ','کلید','روشن','خاموش','کن','کنه','را','رو','به','یه','یک','و','لطفا','لطفاً','برای','شود','شد','روشنش','خاموشش']);
  function voiceTokenMatch(token,word){if(!token||!word)return 0;if(token===word)return 1;if(token.length>=2&&word.startsWith(token))return .94;if(word.length>=2&&token.startsWith(word))return .9;const max=Math.max(token.length,word.length);if(max<3)return 0;const score=1-voiceLev(token,word)/max;return score>=.60?score:0;}
  // Scenario matching is deliberately more tolerant than light matching:
  // ASR may omit or distort one word in a multi-word scenario name.
  function voiceScenarioMatches(name,spoken){
    const ignored=new Set(['حالت','سناریو','سناریوی','اجرا','اجرای','فعال','فعاله','فعالشد','فعالکن','فعالکنید','فعالشه','غیرفعال','غیرفعاله','غیرفعالشد','غیرفعالکن','غیر','کن','کنید','رو','را','روشن','خاموش','بزن','بزنید','برو','بشه','بشود','شود','لطفا','لطفاً']);
    const wanted=[...new Set(voiceNormalize(name).split(' ').filter(x=>x&&!ignored.has(x)))];
    const heard=voiceNormalize(spoken).split(' ').filter(x=>x&&!ignored.has(x));
    if(!wanted.length)return false;
    let matched=0;
    for(const word of wanted){
      if(heard.some(token=>voiceTokenMatch(token,word)>=.70))matched++;
    }
    if(wanted.length===1)return matched===1;
    // For two-word names, one clear anchor is enough; for longer names allow
    // one omitted/misheard word while requiring the majority of the name.
    const required=wanted.length===2?1:Math.max(2,Math.ceil(wanted.length*.60));
    return matched>=required;
  }
  // Cache normalized light labels: partial ASR events arrive frequently, so avoid
  // re-normalizing every label and rebuilding token arrays for every audio chunk.
  let voiceLightNameCache=[];
  function voiceRefreshLightNameCache(){
    voiceLightNameCache=lights.map((l,i)=>({index:i,name:l.name,full:voiceNormalize(l.name).split(' ').filter(x=>x&&!['چراغ','چراغه','لامپ','کلید'].includes(x))}));
    // اگر نام چراغ هنگام فعال بودن میکروفن تغییر کرد، واژگان Grammar نیز بدون قطع میکروفن بازسازی می‌شود.
    if(voiceActive&&voiceRecognizer&&voiceModel?.ready)voiceRebuildRecognizerGrammar();
  }

  // Vosk Browser 0.0.8 exposes the documented KaldiRecognizer(sampleRate, grammar)
  // overload. The grammar is built from the user's current labels and command vocabulary.
  // [unk] keeps an escape path for words outside the command list.
  function voiceBuildCommandGrammar(){
    const phrases=new Set(['[unk]']);
    const add=value=>{const p=voiceNormalize(value);if(p)phrases.add(p);};
    const addTarget=(label)=>{
      const raw=voiceNormalize(label);
      const short=raw.replace(/^(چراغه?|لامپ|کلید)\s+/,'').trim();
      const forms=[...new Set([raw,short,`چراغ ${short}`,`لامپ ${short}`,`کلید ${short}`].filter(Boolean))];
      const on=['روشن','روشن کن','روشنش کن','روشن کنید'];
      const off=['خاموش','خاموش کن','خاموشش کن','خاموش کنید'];
      forms.forEach(f=>{
        add(f);
        on.forEach(a=>{add(`${f} ${a}`);add(`${a} ${f}`);});
        off.forEach(a=>{add(`${f} ${a}`);add(`${a} ${f}`);});
      });
      return forms;
    };
    const lightTargets=[];
    (lights||[]).forEach(l=>lightTargets.push(...addTarget(l.name||'')));
    const coolerTargets=['کولر','سرمایش','فن'];
    const fast=['دور تند','روی دور تند','تند','دور سریع','سریع','زیاد','بالا'];
    const slow=['دور کند','روی دور کند','کند','دور آهسته','آهسته','کم','ضعیف'];
    coolerTargets.forEach(t=>{
      add(t);['روشن','روشن کن','خاموش','خاموش کن'].forEach(a=>{add(`${t} ${a}`);add(`${a} ${t}`);});
      fast.forEach(a=>{add(`${t} ${a}`);add(`${a} ${t}`);});
      slow.forEach(a=>{add(`${t} ${a}`);add(`${a} ${t}`);});
    });
    // All-light commands.
    ['همه چراغ ها','تمام چراغ ها','هر چهار چراغ','همه لامپ ها','تمام لامپ ها'].forEach(t=>{
      ['روشن','روشن کن','خاموش','خاموش کن'].forEach(a=>add(`${t} ${a}`));
    });
    // Scenario grammar: common Persian word orders and conversational forms.
    // Keep this isolated from the light/cooler vocabulary that already works well.
    (scenarios||[]).forEach(sc=>{
      const name=voiceNormalize(sc.name||'');if(!name)return;
      const labels=[name,`حالت ${name}`,`سناریو ${name}`,`سناریوی ${name}`];
      const actions=['فعال','فعال کن','فعال کنید','رو فعال کن','را فعال کن','روشن کن','اجرا','اجرا کن','اجرا کنید','رو اجرا کن','را اجرا کن','بزن','بزنش','انجام بده','غیرفعال','غیرفعال کن','غیرفعال کنید','غیر فعال','غیر فعال کن','غیر فعالش کن'];
      labels.forEach(label=>{
        add(label);
        actions.forEach(a=>{add(`${label} ${a}`);add(`${a} ${label}`);});
      });
      // Natural spoken forms without the leading word «حالت/سناریو».
      ['رو اجرا کن','اجراش کن','رو فعال کن','فعال کن','غیرفعال کن','غیر فعال کن','رو غیرفعال کن'].forEach(a=>add(`${name} ${a}`));
    });
    ['کولر هوشمند فعال','کولر هوشمند فعال کن','کولر هوشمند غیرفعال','کولر هوشمند غیرفعال کن',
     'میکروفن خاموش','میکروفن را خاموش کن','قطع میکروفن'].forEach(add);
    // Timer grammar covers the numbers accepted by the existing Persian number parser.
    const numberWords=['یک','یه','دو','سه','چهار','پنج','شش','شیش','هفت','هشت','نه','ده','یازده','دوازده','سیزده','چهارده','پانزده','پونزده','شانزده','هفده','هجده','نوزده','بیست','سی','چهل','پنجاه','شصت'];
    const numberForms=[...numberWords];
    for(let i=1;i<=30;i++)numberForms.push(String(i));
    [40,50,60].forEach(n=>numberForms.push(String(n)));
    const timerTargets=[...new Set([...(lights||[]).map(l=>voiceNormalize(l.name||'')).filter(Boolean),'کولر','سرمایش'])];
    timerTargets.forEach(target=>numberForms.forEach(n=>['دقیقه','ساعت','ثانیه'].forEach(unit=>{
      add(`${target} تایمر ${n} ${unit}`);add(`تایمر ${target} ${n} ${unit}`);
    })));
    return [...phrases];
  }
  function voiceMakeRecognizer(){
    const grammar=JSON.stringify(voiceBuildCommandGrammar());
    // The second constructor argument is implemented by vosk-browser 0.0.8's
    // model.d.ts and forwarded to Vosk's makeRecognizerWithGrammar WASM binding.
    const recognizer=new voiceModel.KaldiRecognizer(voiceContext.sampleRate,grammar);
    recognizer.on('partialresult',voiceOnPartial);
    recognizer.on('result',voiceOnFinal);
    recognizer.on('error',e=>voiceSay('خطای تشخیص گفتار: '+(e?.message||String(e))));
    return recognizer;
  }
  function voiceRebuildRecognizerGrammar(){
    if(!voiceModel?.ready||!voiceContext||!voiceActive)return;
    try{
      const previous=voiceRecognizer;
      const next=voiceMakeRecognizer();
      voiceRecognizer=next;
      try{previous?.remove?.();}catch{}
      voiceSay('واژگان تشخیص گفتار با نام‌های فعلی چراغ‌ها و سناریوها به‌روزرسانی شد.');
    }catch(e){console.warn('Vosk grammar rebuild failed',e);voiceSay('به‌روزرسانی واژگان انجام نشد؛ موتور قبلی حفظ شد.');}
  }
  voiceRefreshLightNameCache();
  function voiceFindLight(t){
    const tokens=voiceCommandNormalize(t).split(' ').filter(Boolean);
    // نام چراغ‌ها فقط از تنظیمات همین کاربر خوانده می‌شوند؛ هیچ نام یا جایگزینی ثابت وجود ندارد.
    const usable=tokens.filter(x=>!voiceFiller.has(x));
    let best=null,secondBest=null;
    voiceLightNameCache.forEach(entry=>{
      const i=entry.index,full=entry.full;
      // نام نمایشی چراغ و شکل کوتاه آن (مثلاً «چراغ حیاط» و «حیاط») هر دو معتبرند.
      if(!full.length)return;
      let matched=0,score=0;const usedTokens=new Set();
      for(const name of full){
        let local=0,localIndex=-1;
        for(let ti=0;ti<usable.length;ti++){if(usedTokens.has(ti))continue;const token=usable[ti];const candidate=voiceTokenMatch(token,name);if(candidate>local){local=candidate;localIndex=ti;}}
        if(local>=.72&&localIndex>=0){matched++;score+=local;usedTokens.add(localIndex);}
      }
      // نام‌های چندبخشی باید عمدتاً کامل شنیده شوند؛ از انتخاب اشتباه چراغ جلوگیری می‌کند.
      const ratio=matched/full.length;
      const threshold=.72;
      if(ratio>=threshold){
        const value=(score/Math.max(1,matched))*(.7+.3*ratio);
        if(!best||value>best.value){secondBest=best;best={index:i,value};}else if(!secondBest||value>secondBest.value){secondBest={index:i,value};}
      }
    });
    // اگر کاربر فقط هستهٔ یکتای نام چندبخشی را بگوید (مثلاً «اتاق» به‌جای «چراغ اتاق»)،
    // آن را فقط وقتی می‌پذیریم که همان واژه در نام هیچ چراغ دیگری نباشد.
    if(!best){
      const partial=[];
      voiceLightNameCache.forEach(entry=>{
        if(entry.full.length<2)return;
        const hits=usable.filter(token=>entry.full.some(name=>voiceTokenMatch(token,name)>=.78));
        if(hits.length===1)partial.push({index:entry.index,token:hits[0]});
      });
      const unique=partial.filter(p=>partial.every(q=>q.index===p.index||q.token!==p.token));
      if(unique.length===1)return unique[0].index;
    }
    // If two custom names sound almost equally close, refuse rather than switching the wrong light.
    if(best&&secondBest&&best.value-secondBest.value<.08)return null;
    if(best)return best.index;
    // پشتیبانی از شماره چراغ‌ها در کنار نام‌های قابل ویرایش.
    const compact=voiceCompact(t);
    // A bare number in ordinary speech must never be mistaken for a lamp command.
    // Accept common ASR truncation of «چراغ» only when a valid lamp number follows.
    const numberWords={'یک':0,'یکی':0,'یه':0,'اول':0,'اولی':0,'اولین':0,'۱':0,'1':0,'دو':1,'دوتا':1,'دوم':1,'دومی':1,'دومین':1,'۲':1,'2':1,'سه':2,'سهتا':2,'سوم':2,'سومی':2,'سومین':2,'۳':2,'3':2,'چهار':3,'چهارتا':3,'چهارم':3,'چهارمی':3,'چهارمین':3,'۴':3,'4':3,'پنج':4,'پنجم':4,'پنجمی':4,'۵':4,'5':4,'شش':5,'شیش':5,'ششم':5,'۶':5,'6':5,'هفت':6,'هفتم':6,'۷':6,'7':6,'هشت':7,'هشتم':7,'۸':7,'8':7,'نه':8,'نهم':8,'۹':8,'9':8,'ده':9,'دهم':9,'۱۰':9,'10':9,'یازده':10,'یازدهم':10,'۱۱':10,'11':10,'دوازده':11,'دوازدهم':11,'۱۲':11,'12':11,'سیزده':12,'سیزدهم':12,'۱۳':12,'13':12,'چهارده':13,'چهاردهم':13,'۱۴':13,'14':13,'پانزده':14,'پانزدهم':14,'۱۵':14,'15':14,'شانزده':15,'شانزدهم':15,'۱۶':15,'16':15};
    const hasNumber=tokens.some(w=>Object.prototype.hasOwnProperty.call(numberWords,w));
    const hasLampCue=tokens.some(w=>['چراغ','چراغه','لامپ','کلید'].includes(w)) ||
      (tokens.includes('اغ')&&hasNumber) ||
      [...Object.keys(numberWords)].some(w=>compact.includes('چراغ'+w)||compact.includes('کلید'+w)||compact.includes('لامپ'+w));
    if(!hasLampCue)return null;
    for(const [w,i] of Object.entries(numberWords))if((tokens.includes(w)||compact.includes('چراغ'+w)||compact.includes('کلید'+w)||compact.includes('لامپ'+w))&&i<lights.length)return i;
    return null;
  }
  // استخراج وضعیت فقط از واژه‌های شناخته‌شده؛ حروف آغازینِ عمومی باعث
  // تبدیل کلمات عادی مثل «رفت/رنگ/خانه» به فرمان روشن یا خاموش نمی‌شوند.
  // متن خام دیبا در هیچ مرحله‌ای دست‌کاری نمی‌شود.
  function voiceStatusFromText(t,hasTarget=false){
    const n=voiceNormalize(t);
    const tokens=n.split(' ').filter(Boolean);
    const idx=voiceFindLight(t);
    const targetWords=new Set();
    if(idx!==null){const entry=voiceLightNameCache.find(x=>x.index===idx);if(entry)entry.full.forEach(w=>targetWords.add(w));}
    const ignored=new Set(['چراغ','چراغه','لامپ','کلید','کن','کنه','را','روی','به','برای','و','یه','یک','لطفا','لطفاً','شود','شد','کرد','کرده','است','بشه','بشود','هم','رو','روشو']);
    const offWords=new Set(['خاموش','خاموشه','خاموشن','خاموشش','خاموششکن','خاموشکن','خامو','خموش','خاموشبشه','خاموشبشود']);
    const onWords=new Set(['روشن','روشنه','روشنن','روشنش','روشنشکن','روشنکن','روشنبشه','روشنبشود']);
    let hasOff=false,hasOn=false;
    // دو مسیر مستقل و سبک: تطبیق نامِ دلخواه از تنظیمات کاربر، و تشخیص فعل از
    // انتهای عبارت. این دو نتیجه با هم ترکیب می‌شوند؛ صدای ورودی و متن خام تغییر نمی‌کند.
    const targetPositions=tokens.map((x,i)=>targetWords.has(x)?i:-1).filter(i=>i>=0);
    const lastMeaningful=tokens.map((x,i)=>({x,i})).filter(o=>!ignored.has(o.x)&&!targetWords.has(o.x));
    for(const x of tokens){
      if(targetWords.has(x)||ignored.has(x))continue;
      if(offWords.has(x))hasOff=true;
      if(onWords.has(x))hasOn=true;
    }
    // Vosk گاهی «خاموش» را به «خام»، «خا» یا «خانم» می‌شنود.
    // فقط وقتی نام چراغ مستقل و معتبر پیدا شده و این واژه در انتهای فرمان است،
    // آن را به‌عنوان احتمال خاموشی می‌پذیریم؛ هیچ اسم اتاقی از پیش تعریف نشده است.
    if(!hasOff&&!hasOn&&idx!==null&&lastMeaningful.length){
      const tail=lastMeaningful[lastMeaningful.length-1].x;
      const offFragments=new Set(['خا','خام','خامو','خمو','خموش','خانم']);
      const onFragments=new Set(['روش','روشا','روشان','روشه','روشن']);
      if(offFragments.has(tail))hasOff=true;
      else if(onFragments.has(tail))hasOn=true;
    }
    // تک‌حرف‌ها فقط در پاسخ صریح به درخواست دومرحله‌ای پذیرفته می‌شوند؛
    // هجاهای مبهم «خا/رو» هرگز به‌تنهایی فرمان اجرا نمی‌کنند.
    if(voicePendingLight!==null&&tokens.length===1){if(tokens[0]==='خ')hasOff=true;if(tokens[0]==='ر')hasOn=true;}
    if(!hasOff&&!hasOn&&/(همه چراغ|تمام چراغ|هر چهار چراغ|همه لامپ|همه لامپ‌ها|تمام لامپ‌ها|همه چراغ‌ها)/.test(n)){
      hasOff=tokens.some(x=>offWords.has(x));hasOn=tokens.some(x=>onWords.has(x));
    }
    if(hasOff===hasOn)return null;
    return hasOff?'off':'on';
  }

  // خواندن عددهای فارسی/عربی و عددهای ترکیبی گفتاری (مثلاً «بیست و پنج دقیقه»).
  function voiceParseNumber(t){
    const allWords=voiceNormalize(t).split(' ');const unitIndex=allWords.findIndex(x=>['دقیقه','دقیقه‌ای','ساعت','ثانیه'].includes(x));
    // نزدیک‌ترین عدد پیش از واحد زمان انتخاب می‌شود تا شماره چراغ با مدت تایمر اشتباه نشود.
    const words=unitIndex>=0?allWords.slice(Math.max(0,unitIndex-5),unitIndex):allWords;
    const digit=words.join(' ').match(/[0-9۰-۹٠-٩]+/);if(digit){const normalized=digit[0].replace(/[۰-۹٠-٩]/g,d=>{const fa='۰۱۲۳۴۵۶۷۸۹'.indexOf(d);return String(fa>=0?fa:'٠١٢٣٤٥٦٧٨٩'.indexOf(d));});const n=Number(normalized);return Number.isFinite(n)?n:0;}
    const units={'صفر':0,'یک':1,'یه':1,'اول':1,'دو':2,'دوم':2,'سه':3,'سوم':3,'چهار':4,'چهارم':4,'پنج':5,'شش':6,'شیش':6,'هفت':7,'هشت':8,'نه':9,'ده':10,'یازده':11,'دوازده':12,'سیزده':13,'چهارده':14,'پونزده':15,'پانزده':15,'شونزده':16,'شانزده':16,'هفده':17,'هجده':18,'هیجده':18,'نوزده':19};
    const tens={'بیست':20,'سی':30,'چهل':40,'پنجاه':50,'شصت':60,'هفتاد':70,'هشتاد':80,'نود':90};
    const hundreds={'صد':100,'یکصد':100,'دویست':200,'سیصد':300,'چهارصد':400,'پانصد':500,'ششصد':600,'هفتصد':700,'هشتصد':800,'نهصد':900};
    for(let i=0;i<words.length;i++){
      if(hundreds[words[i]]!==undefined){let total=hundreds[words[i]],j=i+1;if(words[j]==='و')j++;if(tens[words[j]]!==undefined){total+=tens[words[j]];j++;if(words[j]==='و')j++;if(units[words[j]]!==undefined)total+=units[words[j]];}else if(units[words[j]]!==undefined)total+=units[words[j]];return total;}
      if(tens[words[i]]!==undefined){const next=words[i+1]==='و'?words[i+2]:words[i+1];return tens[words[i]]+(units[next]||0);}
      if(units[words[i]]!==undefined)return units[words[i]];
    }
    return 0;
  }
  async function voiceSetLight(i,on){
    if(i==null||!lights[i])return;
    const now=Date.now(),key=`light:${i}:${on?'on':'off'}`;
    if(key===voiceLastActionKey&&now-voiceLastActionAt<2200)return;
    // Diba/browser ممکن است از یک گفتار دو نتیجه نهاییِ متناقض بدهد؛ نتیجه مخالفِ
    // همان چراغ در بازه بسیار کوتاه نادیده گرفته می‌شود تا چراغ خودبه‌خود برنگردد.
    if(voiceRecentLightCommandState[i]!==null&&voiceRecentLightCommandState[i]!==!!on&&now-voiceRecentLightCommandAt[i]<3000){
      voiceSay(`نتیجه متناقض و دیررس برای ${lights[i].name} نادیده گرفته شد.`);return;
    }
    voiceLastActionKey=key;voiceLastActionAt=now;
    voiceRecentLightCommandAt[i]=now;voiceRecentLightCommandState[i]=!!on;
    if(!!lights[i].on===!!on){clearLightTimerForOverride(i);const accepted=window.SmartHomeESP?await window.SmartHomeESP.command('set_light',lightAddress(i)):false;if(accepted)voiceSay(`فرمان دستی ثبت شد؛ ${lights[i].name} همچنان ${on?'روشن':'خاموش'} است.`);else voiceSay('فرمان چراغ از دستگاه تأیید نشد.');return;}
    clearLightTimerForOverride(i);lights[i].on=!!on;renderLights();const accepted=await saveLight(i);if(accepted)voiceSay(`فرمان اجرا شد: ${lights[i].name} ${on?'روشن':'خاموش'} شد.`);else voiceSay('تغییر چراغ در دستگاه تأیید نشد.');
  }
  async function voiceSetCooling(mode){const key=`cooling:${mode}`,now=Date.now();if(key===voiceLastActionKey&&now-voiceLastActionAt<2200)return;voiceLastActionKey=key;voiceLastActionAt=now;const accepted=window.SmartHomeESP?await window.SmartHomeESP.command('set_cooling',{mode,manual:true}):false;if(!accepted){voiceSay('فرمان کولر از دستگاه تأیید نشد.');return;}if(coolRepeatState){clearInterval(coolRepeatInterval);coolRepeatInterval=null;coolRepeatState=null;try{localStorage.removeItem('sh_cool_repeat')}catch{}}clearInterval(coolTimerInterval);coolTimerInterval=null;coolTimerEnd=null;coolTimerPendingOff=false;coolingStateLocalAt=Date.now();setCooling(mode);voiceSay(mode==='off'?'خاموش شدن کولر تأیید شد.':mode==='slow'?'روشن شدن کولر روی دور کند تأیید شد.':'روشن شدن کولر روی دور تند تأیید شد.');}
  // Intent extraction is independent from speech recognition: it receives only
  // Diba's final transcript and returns a structured action or an explicit prompt.
  function voiceInterpretCommand(raw){
    const t=voiceNormalize(raw);
    if(!t||!voiceHasCommandCue(t))return null;
    if(/میکروفن خاموش|غیرفعال کن|قطع میکروفن/.test(t))return {type:'microphone',enabled:false};
    if(/(?:کولر|سرمایش)\s*هوشمند/.test(t)||/کولرهوشمند/.test(voiceCompact(t)))
      return {type:'auto_cooling',enabled:voiceToggleStateFromText(t)!=='disable'&&!/(خاموش)/.test(t)};

    const scene=scenarios.find(x=>voiceScenarioMatches(x.name,t)||
      (String(x.id)==='night'&&/(^|\s)شب($|\s)/.test(t)));
    if(scene){
      const toggle=voiceToggleStateFromText(t);
      const disableCue=/(غیرفعال|غیر\s*فعال)/.test(t);
      const enableCue=/(^|\s)فعال(ه|ن|شد|کن|کنید|بشه|بشود|شود)?($|\s)/.test(t)||/فعاله|فعالشد|فعالکن/.test(voiceCompact(t));
      const runCue=/(سناریو|اجرا|حالت|حالا|بزن|انجام بده)/.test(t)||voiceCompact(t)===voiceCompact(scene.name);
      if(disableCue||toggle==='disable')return {type:'scenario',id:scene.id,action:'disable'};
      if(enableCue||toggle==='enable')return {type:'scenario',id:scene.id,action:'enable'};
      if(runCue)return {type:'scenario',id:scene.id,action:'run'};
    }

    const idx=voiceFindLight(t);
    const status=voiceStatusFromText(t,idx!==null||voicePendingLight!==null);
    const allLights=/(همه چراغ|تمام چراغ|هر چهار چراغ|همه لامپ|همه لامپ‌ها|تمام لامپ‌ها|همه چراغ‌ها)/.test(t);
    if(allLights&&status)return {type:'all_lights',on:status==='on'};

    const amount=voiceParseNumber(t);
    if(/تایمر/.test(t)&&amount>0){
      const unit=/ساعت/.test(t)?'hour':/ثانیه/.test(t)?'second':'minute';
      const mins=unit==='hour'?amount*60:unit==='second'?Math.max(1,Math.ceil(amount/60)):amount;
      if(/کولر|سرمایش/.test(t))return {type:'timer',target:'cooling',minutes:mins,amount,unit};
      const target=idx!==null?idx:voicePendingLight;
      if(target!==null&&target!==undefined)return {type:'timer',target:'light',index:target,minutes:mins,amount,unit};
      return {type:'timer_prompt'};
    }

    if(/کولر|سرمایش|فن/.test(t)){
      // سرعت کولر را مستقل از ترتیب واژه‌ها استخراج کن: «کولر دور کند»،
      // «کولر کند»، «کولر روی دور تند» و «دور کولر تند» همگی معتبرند.
      const coolingFast=/(?:دور\s*)?(?:تند|زیاد|بالا|سریع|قوی)/.test(t)||/(?:تند|زیاد|بالا|سریع|قوی)\s*(?:دور|سرعت)/.test(t);
      const coolingSlow=/(?:دور\s*)?(?:کند|کم|آهسته|ارام|ضعیف)/.test(t)||/(?:کند|کم|آهسته|ارام|ضعیف)\s*(?:دور|سرعت)/.test(t);
      if(status==='off'||/خاموش|خام|^خا$/.test(t))return {type:'cooling',mode:'off'};
      if(coolingFast)return {type:'cooling',mode:'fast'};
      if(coolingSlow)return {type:'cooling',mode:'slow'};
      if(status==='on')return {type:'cooling',mode:'slow'};
      return {type:'cooling_prompt'};
    }
    if(idx!==null){
      if(status)return {type:'light',index:idx,on:status==='on'};
      return {type:'light_prompt',index:idx};
    }
    if(status&&voicePendingLight!==null)return {type:'light',index:voicePendingLight,on:status==='on'};
    if(voicePendingLight!==null)return {type:'pending_light_prompt',index:voicePendingLight};
    return {type:'unrecognized'};
  }

  // Execution layer: only structured, complete intents reach device controls.
  async function voiceRunCommand(raw){
    const t=voiceNormalize(raw);if(!t)return;
    const now=Date.now();
    if(t===voiceLastExecutedCommand&&now-voiceLastExecutedAt<3200)return;
    const intent=voiceInterpretCommand(raw);
    if(!intent)return;
    voiceLastExecutedCommand=t;voiceLastExecutedAt=now;
    const commandText=voiceCommandOnly(t);
    voiceSay('فرمان استخراج‌شده: '+(commandText||'فرمان کامل شناسایی نشد'));
    switch(intent.type){
      case 'microphone':
        if(voiceToggle&&voiceActive)voiceToggle.click();
        return;
      case 'auto_cooling':{
        if(autoEnabled!==intent.enabled){autoEnabled=intent.enabled;const saved=await persistAuto();renderAuto();if(!saved){voiceSay('ذخیرهٔ تنظیم کولر هوشمند تأیید نشد.');return;}}
        voiceSay(intent.enabled?'فعال بودن کولر هوشمند ذخیره شد.':'غیرفعال بودن کولر هوشمند ذخیره شد.');return;
      }
      case 'scenario':{
        const scene=scenarios.find(x=>String(x.id)===String(intent.id));if(!scene)return;
        const ok=intent.action==='disable'?await setScenarioEnabled(scene.id,false):await runScenario(scene.id);
        if(ok){if(intent.action==='disable')voiceSay(`سناریوی ${scene.name} غیرفعال شد و وضعیت قبلی تجهیزات بازگردانده شد.`);else voiceSay(`سناریوی ${scene.name} فعال و اجرا شد.`);}
        else voiceSay(`اجرای سناریوی ${scene.name} از دستگاه تأیید نشد.`);
        voicePendingLight=null;return;
      }
      case 'all_lights':{
        let changed=false;const jobs=lights.map((l,i)=>{clearLightTimerForOverride(i);if(!!l.on!==intent.on){l.on=intent.on;changed=true;}return saveLight(i);});
        if(changed)renderLights();Promise.all(jobs).then(results=>voiceSay(results.every(Boolean)?`همه چراغ‌ها ${intent.on?'روشن':'خاموش'} شدند.`:'اجرای فرمان همه چراغ‌ها کامل تأیید نشد.'));voicePendingLight=null;return;
      }
      case 'light':
        voiceSetLight(intent.index,intent.on);voicePendingLight=null;return;
      case 'light_prompt':
        voicePendingLight=intent.index;voiceSay(`${lights[intent.index].name} شناسایی شد؛ برای اجرا فقط «روشن» یا «خاموش» را بگو.`);return;
      case 'cooling':
        voiceSetCooling(intent.mode);voicePendingLight=null;return;
      case 'cooling_prompt':
        voiceSay('کولر شناسایی شد؛ حالا بگو «خاموش»، «کند» یا «تند».');return;
      case 'timer':{
        if(intent.target==='cooling'){
          document.getElementById('coolHours').value=Math.floor(intent.minutes/60);
          document.getElementById('coolMinutes').value=intent.minutes%60;
          document.getElementById('startCoolTimer').click();
          voiceSay('درخواست تایمر کولر ارسال شد؛ نتیجهٔ ثبت در وضعیت تایمر نمایش داده می‌شود.');return;
        }
        document.getElementById('lightTimerSelect').value=String(intent.index);
        document.getElementById('lightTimerHours').value=Math.floor(intent.minutes/60);
        document.getElementById('lightTimerMinutes').value=intent.minutes%60;
        document.getElementById('startLightTimer').click();voicePendingLight=null;
        voiceSay(`تایمر ${lights[intent.index].name} تنظیم شد.`);return;
      }
      case 'timer_prompt':voiceSay('برای تنظیم تایمر، ابتدا نام چراغ یا کولر را هم بگو.');return;
      case 'pending_light_prompt':voiceSay(`هدف ${lights[intent.index].name} آماده است؛ فقط «روشن» یا «خاموش» را بگو.`);return;
      default:voiceSay('وسیله یا فرمان کامل شناسایی نشد؛ نام چراغ یا کولر را واضح‌تر بگو.');return;
    }
  }
  function voiceIntentKey(intent){
    if(!intent)return '';
    switch(intent.type){
      case 'light':return `light:${intent.index}:${intent.on?'on':'off'}`;
      case 'cooling':return `cooling:${intent.mode}`;
      case 'all_lights':return `all:${intent.on?'on':'off'}`;
      case 'scenario':return `scenario:${intent.id}:${intent.action||'run'}`;
      case 'auto_cooling':return `auto:${intent.enabled?'on':'off'}`;
      case 'timer':return `timer:${intent.target}:${intent.index??''}:${intent.minutes}`;
      case 'microphone':return 'microphone:off';
      default:return '';
    }
  }
  function voiceOnPartial(msg){
    const p=msg?.result?.partial||'';if(!p.trim())return;
    // Live partial text is display-only. Never actuate hardware from an unstable hypothesis.
    voiceTranscript.textContent='متن زنده دیبا: '+p;
  }
  function voiceOnFinal(msg){
    const t=msg?.result?.text||'';if(!t.trim())return;
    // نمایش همیشه متن اصلی موتور است؛ هیچ اصلاحی روی transcript انجام نمی‌شود.
    voiceTranscript.textContent='متن خام دیبا: '+t;
    const now=Date.now(),norm=voiceNormalize(t);
    if(norm&&norm===voiceLastFinal&&now-voiceLastFinalAt<1800)return;
    voiceLastFinal=norm;voiceLastFinalAt=now;
    // اگر موتور/نسخه WASM چند فرضیه برگرداند، آن‌ها را موازی از نظر «نام هدف» و
    // «فعل فرمان» ارزیابی می‌کنیم و کامل‌ترین intent را برمی‌گزینیم.
    const alternatives=Array.isArray(msg?.result?.alternatives)?msg.result.alternatives.map(a=>a?.text).filter(x=>typeof x==='string'&&x.trim()):[];
    const candidates=[...new Set([t,...alternatives])];
    let chosen=t,bestScore=-1;
    for(const candidate of candidates){
      const intent=voiceInterpretCommand(candidate);
      if(!intent||intent.type==='unrecognized'||intent.type.endsWith('_prompt'))continue;
      let score=10;
      if(intent.type==='light')score+=100+(voiceFindLight(candidate)!==null?20:0);
      else if(intent.type==='cooling'||intent.type==='all_lights'||intent.type==='scenario')score+=80;
      else if(intent.type==='timer')score+=70;
      else score+=30;
      const words=voiceNormalize(candidate).split(' ').filter(Boolean);
      score+=Math.min(words.length,8)*0.1;
      if(score>bestScore){bestScore=score;chosen=candidate;}
    }
    // اعتماد بیش از حد به میانگین confidence باعث حذف فرمان‌های درست با یک واژه
    // کم‌اطمینان می‌شد؛ فقط وقتی هیچ نشانه معناداری از هدف و فعل نداریم رد می‌کنیم.
    const words=Array.isArray(msg?.result?.result)?msg.result.result.filter(w=>Number.isFinite(w?.conf)):[];
    const avg=words.length?words.reduce((sum,w)=>sum+w.conf,0)/words.length:1;
    const hasResolvedTarget=voiceFindLight(chosen)!==null;
    const hasAction=voiceStatusFromText(chosen,hasResolvedTarget)!==null;
    if(avg<0.16&&!hasResolvedTarget&&!hasAction){voiceSay('اطمینان تشخیص پایین بود؛ فرمان اجرا نشد.');return;}
    voiceRunCommand(chosen);
  }
  const VOICE_CACHE_DB='smarthome-voice-cache-v1',VOICE_CACHE_STORE='models',VOICE_CACHE_KEY='diba-fa-small-c244182debe853f83a00a03642830e7507a55d1d';
  function voiceOpenCache(){return new Promise((resolve,reject)=>{if(!window.indexedDB)return reject(new Error('ذخیره‌سازی پایدار این مرورگر در دسترس نیست.'));const req=indexedDB.open(VOICE_CACHE_DB,1);req.onupgradeneeded=()=>{const db=req.result;if(!db.objectStoreNames.contains(VOICE_CACHE_STORE))db.createObjectStore(VOICE_CACHE_STORE);};req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error||new Error('بازکردن حافظه مدل ناموفق بود.'));});}
  async function voiceReadCachedModel(){const db=await voiceOpenCache();try{return await new Promise((resolve,reject)=>{const tx=db.transaction(VOICE_CACHE_STORE,'readonly'),r=tx.objectStore(VOICE_CACHE_STORE).get(VOICE_CACHE_KEY);r.onsuccess=()=>resolve(r.result||null);r.onerror=()=>reject(r.error||new Error('خواندن مدل ذخیره‌شده ناموفق بود.'));tx.onabort=()=>reject(tx.error||new Error('خواندن حافظه مدل لغو شد.'));});}finally{db.close();}}
  async function voiceWriteCachedModel(blob){if(!(blob instanceof Blob)||blob.size<1024*1024)throw new Error('فایل مدل ناقص است و ذخیره نشد.');const db=await voiceOpenCache();try{await new Promise((resolve,reject)=>{const tx=db.transaction(VOICE_CACHE_STORE,'readwrite');tx.objectStore(VOICE_CACHE_STORE).put(blob,VOICE_CACHE_KEY);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error||new Error('ذخیره مدل کامل نشد.'));tx.onabort=()=>reject(tx.error||new Error('ذخیره مدل لغو شد.'));});const check=await new Promise((resolve,reject)=>{const tx=db.transaction(VOICE_CACHE_STORE,'readonly'),r=tx.objectStore(VOICE_CACHE_STORE).get(VOICE_CACHE_KEY);r.onsuccess=()=>resolve(r.result||null);r.onerror=()=>reject(r.error||new Error('بررسی ذخیره مدل ناموفق بود.'));});if(!(check instanceof Blob)||check.size!==blob.size)throw new Error('بررسی نهایی حافظه نشان داد فایل کامل ذخیره نشده است.');return check.size;}finally{db.close();}}
  async function voiceSavePreference(enabled){const value=enabled?'1':'0';try{localStorage.setItem('sh_voice_enabled',value);if(localStorage.getItem('sh_voice_enabled')!==value)throw new Error('مرورگر مقدار را نگه نداشت.');}catch(e){voiceState('ذخیره وضعیت میکروفن ناموفق بود',e?.message||'حافظه مرورگر در دسترس نیست.');}}
  async function voiceDownloadModel(){const response=await fetch(voiceModelUrl,{method:'GET',mode:'cors',credentials:'omit',cache:'force-cache'});if(!response.ok)throw new Error('دریافت مدل فارسی ناموفق بود: '+response.status);let blob;
    if(response.body?.getReader){const reader=response.body.getReader(),parts=[];let received=0;const total=Number(response.headers.get('content-length'))||0;while(true){const part=await reader.read();if(part.done)break;parts.push(part.value);received+=part.value.byteLength;const mb=(received/1048576).toFixed(1);const totalText=total?' از '+(total/1048576).toFixed(1)+' مگابایت':'';voiceState('در حال دریافت موتور گفتار',`دریافت ${mb}${totalText}؛ پس از اتمام در حافظه گوشی ذخیره می‌شود.`);}blob=new Blob(parts,{type:'application/gzip'});
    }else{blob=await response.blob();voiceState('دریافت موتور کامل شد','در حال ذخیره مدل روی گوشی…');}return blob;}
  let voiceLibraryPromise=null;
  function voiceEnsureLibrary(){
    if(window.Vosk&&typeof window.Vosk.Model==='function')return Promise.resolve();
    if(voiceLibraryPromise)return voiceLibraryPromise;
    const load=url=>new Promise((resolve,reject)=>{
      const script=document.createElement('script');let done=false;
      const finish=err=>{if(done)return;done=true;clearTimeout(timer);script.onload=script.onerror=null;if(err){script.remove();reject(err);}else resolve();};
      const timer=setTimeout(()=>finish(new Error('Voice library timeout')),12000);
      script.src=url;script.async=true;script.onload=()=>finish(window.Vosk&&typeof window.Vosk.Model==='function'?null:new Error('Voice library unavailable'));script.onerror=()=>finish(new Error('Voice library unavailable'));document.head.appendChild(script);
    });
    voiceLibraryPromise=load('https://cdn.jsdelivr.net/npm/vosk-browser@0.0.8/dist/vosk.js').catch(()=>load('https://unpkg.com/vosk-browser@0.0.8/dist/vosk.js')).catch(e=>{voiceLibraryPromise=null;throw e;});
    return voiceLibraryPromise;
  }
  async function voiceLoadModel(){if(voiceModel?.ready)return true;if(voiceLoading)return false;voiceLoading=true;voiceState('در حال آماده‌سازی موتور گفتار','ابتدا حافظه گوشی بررسی می‌شود؛ دانلود دوباره فقط در صورت نبود مدل است.');voiceSay('در حال بررسی مدل ذخیره‌شده…');
    try{await voiceEnsureLibrary();let modelBlob=null,fromCache=false;
      try{modelBlob=await voiceReadCachedModel();if(modelBlob instanceof Blob&&modelBlob.size>1024*1024)fromCache=true;else modelBlob=null;}catch(cacheErr){console.warn('Voice cache read failed',cacheErr);}
      if(!modelBlob){voiceState('مدل در گوشی پیدا نشد','در حال دانلود یک‌باره مدل فارسی…');voiceSay('دانلود موتور گفتار فارسی شروع شد.');modelBlob=await voiceDownloadModel();
        try{const persistent=await navigator.storage?.persist?.();const savedBytes=await voiceWriteCachedModel(modelBlob);const mb=(savedBytes/1048576).toFixed(1);voiceState('ذخیره و بررسی مدل موفق بود',`نسخه ${mb} مگابایتی در حافظه داخلی مرورگر ثبت و دوباره‌خوانی شد. ماندگاری نهایی به سیاست حافظه گوشی وابسته است${persistent?'؛ مرورگر ماندگاری را تأیید کرد.':'؛ مرورگر تضمین ماندگاری نداده است.'}`);voiceSay('ذخیره مدل بررسی شد و موفق بود.');}
        catch(cacheErr){console.warn('Voice cache write failed',cacheErr);voiceState('مدل فعلاً بارگذاری می‌شود','ذخیره دائمی توسط مرورگر پذیرفته نشد؛ ممکن است دفعه بعد دوباره دانلود شود.');voiceSay('مدل دریافت شد، اما ذخیره دائمی مرورگر موفق نبود.');}
      }else{voiceState('نسخه پشتیبان مدل پیدا شد',`فایل ذخیره‌شده ${ (modelBlob.size/1048576).toFixed(1) } مگابایتی از حافظه گوشی خوانده شد؛ در صورت ناسازگاری Blob، موتور به روش سازگار مرورگر برمی‌گردد.`);voiceSay('نسخه ذخیره‌شده پیدا شد؛ در حال راه‌اندازی موتور.');}
      // Prefer the IndexedDB archive. Some Android workers cannot fetch Blob URLs,
      // so on that specific failure retry the known-good HTTPS URL automatically.
      const loadVoskSource=async(source)=>{voiceModel=new Vosk.Model(source);
        await new Promise((resolve,reject)=>{let done=false;const finish=e=>{if(done)return;done=true;clearTimeout(timeout);e?reject(e):resolve();};const timeout=setTimeout(()=>finish(new Error('بارگذاری مدل بیش از ۱۸۰ ثانیه طول کشید.')),180000);voiceModel.on('load',m=>m?.result===false?finish(new Error('بارگذاری مدل ناموفق بود.')):finish());voiceModel.on('error',m=>finish(new Error(m?.error||'خطای داخلی موتور گفتار')));});
        if(!voiceModel?.ready)throw new Error('مدل گفتار آماده نشد.');};
      if(modelBlob){voiceModelObjectUrl=URL.createObjectURL(modelBlob);try{await loadVoskSource(voiceModelObjectUrl);}
        catch(blobErr){try{voiceModel?.terminate?.()}catch{}voiceModel=null;if(voiceModelObjectUrl){URL.revokeObjectURL(voiceModelObjectUrl);voiceModelObjectUrl=null;}
          voiceState('استفاده از نسخه ذخیره‌شده ممکن نشد','سازگاری مرورگر؛ تلاش با نشانی اصلی مدل…');await loadVoskSource(voiceModelUrl);}}
      else{await loadVoskSource(voiceModelUrl);}
      voiceSay('موتور گفتار آماده شد.');return true;
    }catch(e){try{voiceModel?.terminate?.()}catch{}voiceModel=null;voiceState('بارگذاری موتور گفتار ناموفق بود',e.message||String(e));voiceSay('خطا در بارگذاری مدل: '+(e.message||String(e)));return false;}finally{voiceLoading=false;}}
  function voiceStopAudio(){if(voiceProcessor){voiceProcessor.onaudioprocess=null;try{voiceProcessor.disconnect()}catch{}voiceProcessor=null;}if(voiceSource){try{voiceSource.disconnect()}catch{}voiceSource=null;}if(voiceAnalyser){try{voiceAnalyser.disconnect()}catch{}voiceAnalyser=null;}if(voiceMediaDestination){try{voiceMediaDestination.disconnect()}catch{}voiceMediaDestination=null;}if(voiceRecordStream){voiceRecordStream.getTracks().forEach(t=>{try{t.stop()}catch{}});voiceRecordStream=null;}if(voiceGain){try{voiceGain.disconnect()}catch{}voiceGain=null;}if(voiceInputGain){try{voiceInputGain.disconnect()}catch{}voiceInputGain=null;}[voiceHighPass,voiceLowPass,voiceHumFilter,voiceCompressor].forEach(n=>{try{n?.disconnect()}catch{}});voiceHighPass=voiceLowPass=voiceHumFilter=voiceCompressor=null;if(voiceStream){voiceStream.getTracks().forEach(t=>{try{t.stop()}catch{}});voiceStream=null;}voiceTrack=null;if(voiceContext){try{voiceContext.close()}catch{}voiceContext=null;}voiceActive=false;}
  function voiceInstallResumeGesture(){
    if(voiceResumeGestureHandler)return;
    voiceResumeGestureHandler=e=>{
      if(e?.target?.closest?.('#voiceToggle'))return;
      document.removeEventListener('pointerdown',voiceResumeGestureHandler,true);
      voiceResumeGestureHandler=null;
      voiceStartAudio(true);
    };
    document.addEventListener('pointerdown',voiceResumeGestureHandler,true);
  }
  function voiceCreateAudioContext(){
    const Ctx=window.AudioContext||window.webkitAudioContext;
    if(!Ctx)throw new Error('مرورگر از پردازش صوت پشتیبانی نمی‌کند.');
    try{return new Ctx({sampleRate:16000,latencyHint:'interactive'});}
    catch{return new Ctx({latencyHint:'interactive'});}
  }
  async function voiceStartAudio(fromGesture=false){
    if(voiceActive)return true;
    if(voiceStarting)return false;
    voiceStarting=true;
    let earlyResume=null;
    try{
      if(!navigator.mediaDevices?.getUserMedia)throw new Error('صفحه باید با HTTPS و مرورگر به‌روز باز شود.');
      // On a real tap, resume/create AudioContext immediately, before any await,
      // so the browser still recognizes the user's activation.
      if(fromGesture){
        if(!voiceContext)voiceContext=voiceCreateAudioContext();
        if(voiceContext.state==='suspended')earlyResume=voiceContext.resume();
      }
      voiceState('در حال اتصال میکروفن','در حال بررسی مجوز و آماده‌سازی ورودی صدا…');
      if(!voiceStream){
        voiceStream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false,channelCount:{ideal:1},sampleRate:{ideal:16000}},video:false});
        voiceTrack=voiceStream.getAudioTracks()[0];
        if(!voiceTrack)throw new Error('ورودی میکروفن دریافت نشد.');
        voiceTrack.onended=()=>{
          voiceStopAudio();
          voiceState('میکروفن توسط سیستم متوقف شد','برای اتصال دوباره یک بار صفحه را لمس کن؛ وضعیت فعال بودن ذخیره است.');
          if(voiceToggle){voiceToggle.setAttribute('aria-pressed','true');voiceToggle.textContent='اتصال دوباره میکروفن';}
          voiceInstallResumeGesture();
        };
        voiceTrack.onmute=()=>voiceSay('ورودی میکروفن موقتاً توسط سیستم‌عامل بی‌صدا شده است.');
      }
      if(!voiceContext)voiceContext=voiceCreateAudioContext();
      if(voiceContext.state==='suspended'){
        try{
          const resume=earlyResume||voiceContext.resume();
          await Promise.race([Promise.resolve(resume).catch(()=>{}),new Promise(resolve=>setTimeout(resolve,1400))]);
        }catch{}
      }
      if(voiceContext.state!=='running'){
        voiceState('میکروفن آماده است؛ یک لمس لازم است','مرورگر برای فعال‌کردن پردازش صدا پس از بازشدن صفحه، اجازه تعامل کاربر می‌خواهد. یک بار هر جای صفحه را لمس کن.');
        if(voiceToggle){voiceToggle.setAttribute('aria-pressed','true');voiceToggle.textContent='برای اتصال، صفحه را لمس کنید';}
        voiceInstallResumeGesture();
        return false;
      }
      if(!await voiceLoadModel())throw new Error('موتور گفتار آماده نشد؛ وضعیت مدل را بررسی کنید.');
      // Grammar واقعی Vosk فعال است؛ مدل Diba و آرشیو ذخیره‌شده تغییر نمی‌کنند.
      // نام چراغ‌ها و سناریوهای ذخیره‌شده در همان گوشی به فهرست فرمان‌ها افزوده می‌شوند.
      voiceRecognizer=voiceMakeRecognizer();
      voiceSource=voiceContext.createMediaStreamSource(voiceStream);
      voiceAnalyser=voiceContext.createAnalyser();voiceAnalyser.fftSize=2048;voiceSource.connect(voiceAnalyser);
      // Raw PCM path: no AGC, filtering, denoising, normalization or limiter.
      // Samples are copied unchanged into the AudioBuffer consumed by Vosk.
      voiceGain=voiceContext.createGain();voiceGain.gain.value=0; // mute monitoring; does not alter PCM sent to Vosk
      const voiceChunkSize=2048;
      const voiceFrameBuffer=voiceContext.createBuffer(1,voiceChunkSize,voiceContext.sampleRate);
      const voiceFrameData=voiceFrameBuffer.getChannelData(0);
      voiceProcessor=voiceContext.createScriptProcessor(voiceChunkSize,1,1);
      voiceProcessor.onaudioprocess=e=>{if(!voiceActive||!voiceRecognizer)return;try{
        const src=e.inputBuffer.getChannelData(0);
        voiceFrameData.set(src);
        voiceRecognizer.acceptWaveform(voiceFrameBuffer);
      }catch(err){voiceSay('خطای پردازش صدا: '+(err?.message||String(err)));}};
      voiceSource.connect(voiceProcessor);voiceProcessor.connect(voiceGain);voiceGain.connect(voiceContext.destination);
      voiceActive=true;
      if(voiceResumeGestureHandler){document.removeEventListener('pointerdown',voiceResumeGestureHandler,true);voiceResumeGestureHandler=null;}
      if(voiceToggle){voiceToggle.setAttribute('aria-pressed','true');voiceToggle.textContent='غیرفعال‌سازی میکروفن';}
      voiceState('متصل شد','صدای خام بدون حذف نویز یا تقویت خودکار دریافت می‌شود؛ متن موقت فقط نمایش داده می‌شود و فرمان پس از نتیجه نهایی اجرا خواهد شد.');
      voiceSay('میکروفن متصل شد و آماده دریافت فرمان است.');
      return true;
    }catch(e){
      // Keep the ON preference. If the browser needs a user gesture, offer a
      // one-touch resume instead of resetting the microphone preference OFF.
      voiceStopAudio();
      const permissionDenied=e?.name==='NotAllowedError'||e?.name==='PermissionDeniedError'||e?.name==='SecurityError';
      voiceState(permissionDenied?'دسترسی میکروفن مسدود است':'اتصال میکروفن ناموفق بود',permissionDenied?'مجوز میکروفن این سایت در تنظیمات مرورگر مسدود است؛ مجوز سایت را روی Allow قرار بده و سپس دکمه میکروفن را بزن.':(e?.message||String(e)));
      if(voiceToggle){voiceToggle.setAttribute('aria-pressed','true');voiceToggle.textContent=permissionDenied?'بررسی مجوز و تلاش دوباره':'اتصال دوباره میکروفن';}
      voiceRestoreRetryPending=true;
      if(!permissionDenied)voiceInstallResumeGesture();
      return false;
    }finally{voiceStarting=false;}
  }
  
  let voiceRestoreRetryPending=false;
  if(voiceToggle){voiceToggle.addEventListener('click',async()=>{
    if(voiceActive){
      voiceStopAudio();voiceToggle.setAttribute('aria-pressed','false');voiceToggle.textContent='فعال‌سازی میکروفن';
      voiceRestoreRetryPending=false;await voiceSavePreference(false);
      voiceState('میکروفن غیرفعال است','برای فعال‌سازی دوباره کلید را روشن کنید.');voiceSay('میکروفن با فرمان دستی متوقف شد.');return;
    }
    voiceRestoreRetryPending=true;voiceToggle.setAttribute('aria-pressed','true');voiceToggle.textContent='در حال اتصال میکروفن…';
    await voiceSavePreference(true);const ok=await voiceStartAudio(true);
    if(!ok){voiceRestoreRetryPending=true;voiceToggle.setAttribute('aria-pressed','true');if(voiceContext?.state==='suspended')voiceToggle.textContent='برای اتصال، صفحه را لمس کنید';else voiceToggle.textContent='اتصال دوباره میکروفن';}
  });}


  let deferredInstallPrompt=null;
  window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredInstallPrompt=e;if(installAppBtn)installAppBtn.style.display='inline-flex';});
  window.addEventListener('appinstalled',()=>{deferredInstallPrompt=null;if(installAppBtn){installAppBtn.style.display='none';}voiceSay('خانه هوشمند به صفحه اصلی اضافه شد.');});
  if(installAppBtn){installAppBtn.addEventListener('click',async()=>{if(deferredInstallPrompt){deferredInstallPrompt.prompt();const choice=await deferredInstallPrompt.userChoice;deferredInstallPrompt=null;if(choice?.outcome==='accepted')voiceSay('درخواست نصب تأیید شد.');else voiceSay('نصب انجام نشد؛ هر زمان خواستی دوباره امتحان کن.');return;}voiceSay('مرورگر فعلاً نصب مستقیم را فعال نکرده؛ از منوی مرورگر گزینه «افزودن به صفحه اصلی» را بزن. برنامه اجازه ندارد بدون تأیید تو آیکون بسازد.');});}

  // Restore the saved ON preference: try reconnecting automatically after refresh.
  // If the browser requires a fresh gesture, keep ON saved and install one-touch resume.
  try{if(localStorage.getItem('sh_voice_enabled')==='1'){
    voiceRestoreRetryPending=true;voiceToggle?.setAttribute('aria-pressed','true');
    if(voiceToggle)voiceToggle.textContent='در حال بازیابی میکروفن…';
    voiceState('در حال بازیابی میکروفن','وضعیت فعال بودن ذخیره شده؛ اتصال خودکار در حال تلاش است.');
    setTimeout(()=>{if(!voiceActive&&!voiceStarting)voiceStartAudio(false);},450);
  }}catch{}
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='visible'&&localStorage.getItem('sh_voice_enabled')==='1'){
      if(voiceActive&&voiceContext?.state==='suspended')voiceContext.resume().catch(()=>{});
      else if(!voiceActive&&!voiceStarting)voiceStartAudio(false);
    }
  });

  // Periodic reconciliation: ESP32 state wins over any stale browser cache.
  setInterval(async()=>{
    if(voiceStatePollInFlight)return;voiceStatePollInFlight=true;const pollStartedAt=Date.now();
    try{
      const st=await window.SmartHomeESP.pollState(); if(!st)return;
      const status=st.status||{};
      if(Array.isArray(status.lights)&&typeof lights!=='undefined'){
        let changed=false;const now=Date.now();
        status.lights.forEach((l,i)=>{
          if(i<6&&l){
            // Ignore stale device snapshots briefly after a voice action; otherwise
            // an older ESP32 response can visually reverse the just-applied state.
            if((lightStateLocalAt[i]||0)>pollStartedAt||(voiceRecentLightCommandAt[i]||0)>pollStartedAt||((now-(lightStateLocalAt[i]||0)<15000)&&Boolean(l.on)!==Boolean(lights[i].on)))return;
            const next={...lights[i],...l};
            if((lightStateLocalAt[i]||0)>pollStartedAt || (now-(lightStateLocalAt[i]||0)<15000))next.name=lights[i].name;
            lights[i]=next;rawSet.call(localStorage,'sh_light_'+i,JSON.stringify(next));changed=true;
          }
        });
        if(changed&&typeof renderLights==='function')renderLights();
      }
      if(status.coolingMode&&typeof setCooling==='function'&&(coolingStateLocalAt<=pollStartedAt||Date.now()-coolingStateLocalAt>=15000))setCooling(status.coolingMode);if(typeof status.pumpOn==='boolean'&&(pumpStateLocalAt<=pollStartedAt||Date.now()-pumpStateLocalAt>=15000)){pumpOn=status.pumpOn;if(typeof renderPump==='function')renderPump();}
      if(status.temperatureValid===true&&status.ambientTemp!==null&&status.ambientTemp!==undefined&&Number.isFinite(Number(status.ambientTemp))&&Number(status.ambientTemp)>=0&&Number(status.ambientTemp)<=80&&typeof renderGauge==='function'){
        ambientTemp=Number(status.ambientTemp);rawSet.call(localStorage,'sh_ambient_temp',String(ambientTemp));rawSet.call(localStorage,'sh_ambient_temp_at',String(Date.now()));renderGauge();
      }else if(typeof renderGauge==='function'){
        ambientTemp=NaN;rawRemove.call(localStorage,'sh_ambient_temp');rawRemove.call(localStorage,'sh_ambient_temp_at');renderGauge();
      }
      // Scenario ownership masks outputs; it must not erase device countdowns.
      if(status.lightTimers){
        const deviceTimers={...status.lightTimers};
        // A weekly schedule owns its lamp while active. Remove any stale phone
        // countdown for that lamp so it cannot send a delayed OFF command.
        if(Array.isArray(status.lightScheduleActive))status.lightScheduleActive.forEach((active,i)=>{
          if(active&&i>=0&&i<6){lightTimerGeneration[i]++;delete lightTimers[i];delete lightTimerRetryAt[i];lightTimerSuppressed.add(i);}
        });
        // Ignore stale device snapshots for timers explicitly cancelled by a newer command.
        for(const i of [...lightTimerSuppressed]){if(Object.prototype.hasOwnProperty.call(deviceTimers,String(i)))delete deviceTimers[String(i)];else lightTimerSuppressed.delete(i);}
        persistLightTimerSuppressed();
        const pending=Object.fromEntries(Object.entries(lightTimers||{}).filter(([i,t])=>t&&t.pendingOff&&!status.lightScheduleActive?.[Number(i)]));
        lightTimers={...deviceTimers,...pending};
        rawSet.call(localStorage,'sh_light_timers',JSON.stringify(lightTimers));if(typeof renderLightTimers==='function')renderLightTimers();
      }
      if(status.coolingTimer&&status.coolingTimer.endEpochMs){coolTimerEnd=Number(status.coolingTimer.endEpochMs);try{localStorage.setItem('sh_cool_timer',String(coolTimerEnd))}catch{}}else{coolTimerEnd=null;try{localStorage.removeItem('sh_cool_timer')}catch{};if(coolTimerPendingOff&&status.coolingMode==='off'){coolTimerPendingOff=false;setCooling('off');$('#coolTimerStatus').textContent=uiMessage('تایمر در دستگاه تمام شد و خاموشی کولر تأیید شد.','Device timer expired and cooler OFF was confirmed.');}if(coolTimerInterval){clearInterval(coolTimerInterval);coolTimerInterval=null;}}if(status.repeatEnabled===true&&coolRepeatState){coolRepeatState.phase=status.repeatPhase||coolRepeatState.phase;coolRepeatState.phaseEnd=Number(status.repeatPhaseEndEpochMs)||coolRepeatState.phaseEnd;coolRepeatState.mode=status.repeatMode||coolRepeatState.mode;}else if(status.repeatEnabled===false&&coolRepeatState){clearInterval(coolRepeatInterval);coolRepeatInterval=null;coolRepeatState=null;try{localStorage.removeItem('sh_cool_repeat')}catch{}$('#coolRepeatStatus').textContent='چرخه تکرار در دستگاه غیرفعال است.';}
    }catch(e){}finally{voiceStatePollInFlight=false;}
  },2500);

  // Stable module boundaries for future maintenance and firmware integration.
  // UI components use these services instead of creating their own network paths.
  window.DeltaSmartHome=Object.freeze({
    version:276,
    modules:Object.freeze({
      device:Object.freeze({request:espRequest,command:sendCommand,refresh:()=>window.SmartHomeESP.refresh(),isConnected:()=>espConnected,getState:()=>lastState,flushConfig:key=>window.SmartHomeESP.flushConfig(key)}),
      lighting:Object.freeze({getAll:()=>lights.map(x=>({...x})),set:(index,on)=>{if(!Number.isInteger(index)||index<0||index>=lights.length||typeof on!=='boolean')return false;voiceSetLight(index,on);return true;}}),
      climate:Object.freeze({getMode:()=>coolingMode,set:mode=>{if(!['off','slow','fast'].includes(mode))return false;voiceSetCooling(mode);return true;}}),
      scenarios:Object.freeze({list:()=>scenarios.map(x=>({...x})),run:id=>runScenario(id),setEnabled:(id,enabled)=>setScenarioEnabled(id,!!enabled)}),
      schedules:Object.freeze({readLights:index=>readLightSchedules(index),readCooling:()=>readCoolSchedules(),isActive:(schedule,now,from,to)=>scheduleIsActive(schedule,now,from,to)}),
      voice:Object.freeze({normalize:voiceNormalize,interpret:voiceInterpretCommand,findLight:voiceFindLight,parseDuration:voiceParseNumber,recognizer:()=>voiceRecognizer,isActive:()=>voiceActive})
    })
  });
})();
