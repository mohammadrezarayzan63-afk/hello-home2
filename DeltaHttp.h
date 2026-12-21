#pragma once
// Local HTTP API and Wi-Fi module. CORS is limited to the known DELTA app origins.
// Origin is collected in setup() so the ESP32 can answer Vercel and legacy Solta
// requests without using a wildcard origin.
static bool isDeltaAllowedOrigin(const String& origin){
  return origin == "https://keen-anchor-g45.solta.site" ||
         origin == "https://delta-smart-home.vercel.app" ||
         origin == "https://deltasmarthomev206.vercel.app" ||
         origin == "https://deltasmarthomev230firmware.vercel.app" ||
         origin == "https://delta-smart-home-1.vercel.app";
}
static void sendDeltaCorsHeaders(){
  const String origin = server.header("Origin");
  if(isDeltaAllowedOrigin(origin)) server.sendHeader("Access-Control-Allow-Origin",origin);
  server.sendHeader("Vary","Origin");
  server.sendHeader("Access-Control-Allow-Methods","GET, POST, OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers","Authorization, Content-Type, Accept");
  server.sendHeader("Access-Control-Allow-Private-Network","true");
  server.sendHeader("Access-Control-Max-Age","600");
}
// Explicit CORS preflight response. OPTIONS must never require API credentials:
// browsers send it before the authenticated GET/POST request.
static void handleDeltaPreflight(){
  sendDeltaCorsHeaders();
  server.send(204,"text/plain","");
}
bool requireApiAuth(){
  sendDeltaCorsHeaders();
  if(server.authenticate(API_USER,apiPassword.c_str()))return true;
  server.sendHeader("WWW-Authenticate","Basic realm=\"DELTA SMART HOME\"");
  server.send(401,"application/json; charset=utf-8","{\"ok\":false,\"error\":\"unauthorized\"}");
  return false;
}
static void sendJsonText(int code,const String& out){
  // Stream large JSON responses in chunks; this is safe for both Pinscope and
  // the optional legacy SuperDMZ bridge and avoids a large single write.
  if(out.length()>4096){
    server.setContentLength(out.length());server.send(code,"application/json; charset=utf-8","");
    for(size_t offset=0;offset<out.length();offset+=1024){size_t count=min((size_t)1024,out.length()-offset);server.sendContent(out.c_str()+offset,count);if(deltaTunnelStarted)deltaTunnel.loop();delay(1);}
  }else server.send(code,"application/json; charset=utf-8",out);
}
void sendJson(int code,JsonDocument& d){
  String out;const size_t expected=measureJson(d);
  if(expected&&!out.reserve(expected)){server.send(507,"application/json","{\"ok\":false,\"error\":\"response_memory_failed\"}");return;}
  if(serializeJson(d,out)!=expected){server.send(507,"application/json","{\"ok\":false,\"error\":\"response_serialize_failed\"}");return;}
  sendJsonText(code,out);
}
void sendState(){DynamicJsonDocument d(12000);JsonObject st=d.createNestedObject("status");JsonArray ls=st.createNestedArray("lights");for(int i=0;i<LIGHT_COUNT;i++){JsonObject x=ls.createNestedObject();x["name"]=lightName[i];x["on"]=lightOn[i];x["timerEndEpochMs"]=(uint64_t)lightTimerEnd[i]*1000ULL;x["module"]=(i<2)?1:i;x["channel"]=(i==1)?2:1;}
  JsonObject timers=st.createNestedObject("lightTimers");JsonArray scheduleLights=st.createNestedArray("lightScheduleActive");for(int i=0;i<LIGHT_COUNT;i++){scheduleLights.add(scheduleLightState[i]);if(lightTimerEnd[i]){JsonObject ti=timers.createNestedObject(String(i));ti["endEpochMs"]=(uint64_t)lightTimerEnd[i]*1000ULL;ti["end"]=(uint64_t)lightTimerEnd[i]*1000ULL;}}st["coolingMode"]=coolingMode;st["pumpOn"]=pumpOn;if(isfinite(ambientTemp))st["ambientTemp"]=ambientTemp;else st["ambientTemp"]=nullptr;if(coolingTimerEnd){JsonObject ct=st.createNestedObject("coolingTimer");ct["endEpochMs"]=(uint64_t)coolingTimerEnd*1000ULL;}st["repeatEnabled"]=repeatEnabled;st["repeatPhase"]=repeatPhase;st["repeatPhaseEndEpochMs"]=(uint64_t)repeatPhaseEnd*1000ULL;st["repeatMode"]=repeatMode;st["timeSource"]=timeSource;st["timeValid"]=nowEpoch()!=0;st["homeWifiConnected"]=WiFi.status()==WL_CONNECTED;st["ntpConfigured"]=ntpConfigured;st["temperatureValid"]=isfinite(ambientTemp);st["pumpRequired"]=coolingMode!="off";st["epoch"]=nowEpoch();st["storageReady"]=fsReady;st["activeScenarioId"]=activeScenarioId;st["scenarioOwnsOutputs"]=scenarioBaselineValid;st["manualCoolingOverride"]=manualCoolingOverride;st["scheduleCoolActive"]=scheduleCoolState;st["scheduleCoolManualOverride"]=scheduleCoolOverride;JsonArray lightOverrides=st.createNestedArray("lightScheduleManualOverride");for(bool v:scheduleLightOverride)lightOverrides.add(v);st["autoEnabled"]=autoEnabled;st["autoStart"]=autoStart;st["autoStop"]=autoStop;st["autoMode"]=autoMode;
  JsonObject nw=d.createNestedObject("network");
  nw["mode"]=wifiMode; nw["apSsid"]=AP_SSID; nw["apIp"]=WiFi.softAPIP().toString();
  nw["staConnected"]=(WiFi.status()==WL_CONNECTED); nw["staIp"]=(WiFi.status()==WL_CONNECTED)?WiFi.localIP().toString():"";
  nw["staSsid"]=(WiFi.status()==WL_CONNECTED)?WiFi.SSID():wifiSsid; nw["wifiSetupDone"]=wifiSetupDone;
  nw["localHost"]="delta-home.local"; nw["appUrl"]=DEFAULT_APP_URL;
  const int pinscopeStateValue=(int)pinscope_state();
  const bool pinscopeOnline=(pinscopeStateValue==(int)PINSCOPE_ONLINE);
  const bool superdmzOnline=(deltaTunnelStarted&&deltaTunnel.isOnline());
  const bool pinscopeTerminalFailure=(!pinscopeStarted||pinscopeStateValue==(int)PINSCOPE_REJECTED||pinscopeStateValue==(int)PINSCOPE_STOPPED);
  const bool fallbackEligible=(pinscopeTerminalFailure||pinscopeStalled);
  const char* pinscopeUrlRaw=pinscope_url();
  const char* legacyTunnelUrlRaw=(superdmzOnline?deltaTunnel.publicUrl():"");
  // Never hand the web app a merely configured or CONNECTING URL as if it were usable.
  String resolvedTunnelUrl=(pinscopeOnline&&pinscopeUrlRaw&&strlen(pinscopeUrlRaw)>0)?String(pinscopeUrlRaw):
      ((superdmzOnline&&legacyTunnelUrlRaw&&strlen(legacyTunnelUrlRaw)>0)?String(legacyTunnelUrlRaw):String(""));
  const char* pinscopeStateText=(pinscopeStateValue==(int)PINSCOPE_ONLINE)?"online":
      (pinscopeStateValue==(int)PINSCOPE_CONNECTING)?"connecting":
      (pinscopeStateValue==(int)PINSCOPE_REJECTED)?"rejected":"stopped";
  nw["tunnelConfigured"]=(tunnelToken.length()==48 || configuredTunnelUrl.length()>0 || (pinscopeStarted && !pinscopeTerminalFailure));
  nw["tunnelOnline"]=(pinscopeOnline||superdmzOnline);
  nw["pinscopeState"]=pinscopeStateText; nw["pinscopeStartAccepted"]=pinscopeStarted;
  nw["pinscopeFallbackEligible"]=fallbackEligible;
  nw["pinscopeStalled"]=pinscopeStalled;
  nw["tunnelProvider"]=pinscopeOnline?"pinscope":(superdmzOnline?"superdmz":(pinscopeStarted?"connecting":"none"));
  nw["tunnelUrl"]=resolvedTunnelUrl; nw["tunnelConfiguredUrl"]=configuredTunnelUrl; st["timezoneOffsetMinutes"]=timezoneOffsetMinutes;
  if(d.overflowed()){server.send(507,"application/json","{\"ok\":false,\"error\":\"state_response_overflow\"}");return;}sendJson(200,d);}
void sendConfigState(){
  if(!fsReady){server.send(503,"application/json","{\"ok\":false,\"error\":\"storage_unavailable\"}");return;}
  // Serialize the existing document directly. The previous 110 KB duplicate
  // DynamicJsonDocument consumed a large contiguous heap block while Wi-Fi/TLS
  // were active, which could make config sync fail on a WROOM without PSRAM.
  const size_t expected=measureJson(configStore)+12; // {"storage": + document + }
  String out;if(!out.reserve(expected)){server.send(507,"application/json","{\"ok\":false,\"error\":\"config_response_memory_failed\"}");return;}
  out="{\"storage\":";
  const size_t written=serializeJson(configStore,out);
  out+='}';
  if(written!=expected-12||out.length()!=expected){server.send(507,"application/json","{\"ok\":false,\"error\":\"config_response_serialize_failed\"}");return;}
  sendJsonText(200,out);
}

bool scenarioIdIsActive(const String& id){
  if(!activeScenarioId.length()||!id.length())return false;
  int start=0;while(start<(int)activeScenarioId.length()){int end=activeScenarioId.indexOf(',',start);if(end<0)end=activeScenarioId.length();if(activeScenarioId.substring(start,end)==id)return true;start=end+1;}return false;
}
void addActiveScenarioId(const String& id){if(scenarioIdIsActive(id))return;if(activeScenarioId.length())activeScenarioId+=",";activeScenarioId+=id;}
// Manual-command scenario release is a small transaction: if the command itself
// later fails, restore the previous scenario ownership and persisted runtime.
bool scenarioReleasePending=false,scenarioReleaseHadConfig=false;
static String scenarioReleaseOldRaw="",scenarioReleaseOldIds="";
static bool scenarioReleaseOldValid=false,scenarioReleaseOldManual=false,scenarioReleaseOldPump=false;
void rollbackPendingScenarioRelease(){
  if(!scenarioReleasePending)return;
  restoreConfigStoreKey("sh_scenarios_v2",scenarioReleaseHadConfig,scenarioReleaseOldRaw);
  scenarioBaselineValid=scenarioReleaseOldValid;scenarioBaselineManualOverride=scenarioReleaseOldManual;scenarioBaselinePump=scenarioReleaseOldPump;activeScenarioId=scenarioReleaseOldIds;
  saveRuntime();scenarioReleasePending=false;
}
void commitPendingScenarioRelease(){scenarioReleasePending=false;scenarioReleaseOldRaw="";scenarioReleaseOldIds="";}
// A deliberate user command takes ownership away from every active scenario.
// It preserves the currently visible outputs, but prevents scenarios from blocking or restoring over the user's new command.
bool releaseScenarioForManualCommand(){
  if(!scenarioBaselineValid)return true;
  String raw=getConfigString("sh_scenarios_v2");DynamicJsonDocument d(24000);
  if(raw.length()){
    if(deserializeJson(d,raw)||!d.is<JsonArray>())return false;
    for(JsonObject x:d.as<JsonArray>()){if(x["enabled"]==true){x["enabled"]=false;x.remove("_restore");}}
  }
  scenarioReleaseOldValid=scenarioBaselineValid;scenarioReleaseOldManual=scenarioBaselineManualOverride;scenarioReleaseOldPump=scenarioBaselinePump;
  scenarioReleaseOldIds=activeScenarioId;scenarioReleaseOldRaw=raw;scenarioReleaseHadConfig=configStore.containsKey("sh_scenarios_v2");scenarioReleasePending=true;
  if(raw.length()){
    String out;serializeJson(d,out);
    if(!configStoreCanFit("sh_scenarios_v2",out)){scenarioReleasePending=false;return false;}
    configStore["sh_scenarios_v2"]=out;
  }
  scenarioBaselineValid=false;scenarioBaselineManualOverride=false;scenarioBaselinePump=false;activeScenarioId="";
  d=DynamicJsonDocument(0);
  if(!saveRuntime()){rollbackPendingScenarioRelease();return false;}
  return true;
}

bool restoreScenarioIfDeleted(){
  if(!scenarioBaselineValid)return true;
  String raw=getConfigString("sh_scenarios_v2");DynamicJsonDocument d(24000);
  if(raw.length()&&(deserializeJson(d,raw)||!d.is<JsonArray>()))return false;
  if(!raw.length())d.to<JsonArray>();
  bool oldLights[8],oldBaseLights[8],oldScheduleLights[8],oldScheduleOverrides[8];uint64_t oldTimers[8];
  for(int i=0;i<8;i++){oldLights[i]=lightOn[i];oldTimers[i]=lightTimerEnd[i];oldBaseLights[i]=scenarioBaselineLights[i];oldScheduleLights[i]=scheduleLightState[i];oldScheduleOverrides[i]=scheduleLightOverride[i];}
  String oldCool=coolingMode,oldBaseCool=scenarioBaselineCooling,oldIds=activeScenarioId;
  bool oldPump=pumpOn,oldManual=manualCoolingOverride,oldBaseValid=scenarioBaselineValid,oldBaseManual=scenarioBaselineManualOverride,oldBasePump=scenarioBaselinePump;
  bool oldScheduleCool=scheduleCoolState,oldScheduleCoolOverride=scheduleCoolOverride;
  activeScenarioId="";
  // Keep weekly-schedule ownership flags while a scenario temporarily masks
  // their outputs; evaluateSchedules() will resume or end the interval later.
  for(int i=0;i<8;i++)lightOn[i]=scenarioBaselineLights[i];
  coolingMode=scenarioBaselineCooling;manualCoolingOverride=scenarioBaselineManualOverride;pumpOn=(coolingMode!="off")?true:scenarioBaselinePump;
  bool any=false;
  for(JsonObject scene:d.as<JsonArray>()){
    if(scene["enabled"]!=true)continue;
    const char* sid=scene["id"]|"";if(!sid||!*sid||strlen(sid)>80)continue;addActiveScenarioId(String(sid));any=true;
    JsonArray states=scene["lights"].as<JsonArray>();
    for(int i=0;i<LIGHT_COUNT;i++){String v="keep";if(i<(int)states.size()&&states[i].is<const char*>())v=states[i].as<String>();if(v=="on")lightOn[i]=true;else if(v=="off")lightOn[i]=false;}
    String cm=scene["cooling"]|"keep";if(cm=="off"||cm=="slow"||cm=="fast"){coolingMode=cm;manualCoolingOverride=true;pumpOn=(cm!="off");}
  }
  if(!any){scenarioBaselineValid=false;scenarioBaselineManualOverride=false;scenarioBaselinePump=false;activeScenarioId="";manualCoolingOverride=oldBaseManual;pumpOn=(coolingMode!="off")?true:oldBasePump;}
  d=DynamicJsonDocument(0);
  if(!saveRuntime()){
    for(int i=0;i<8;i++){lightOn[i]=oldLights[i];lightTimerEnd[i]=oldTimers[i];scenarioBaselineLights[i]=oldBaseLights[i];scheduleLightState[i]=oldScheduleLights[i];scheduleLightOverride[i]=oldScheduleOverrides[i];}
    coolingMode=oldCool;pumpOn=oldPump;manualCoolingOverride=oldManual;scenarioBaselineValid=oldBaseValid;scenarioBaselineCooling=oldBaseCool;scenarioBaselineManualOverride=oldBaseManual;scenarioBaselinePump=oldBasePump;activeScenarioId=oldIds;scheduleCoolState=oldScheduleCool;scheduleCoolOverride=oldScheduleCoolOverride;return false;
  }
  sendAllLightModules(true);setCooling(coolingMode,false);setPump(pumpOn,false);return true;
}
void handleConfig(){
  deltaStoreError="none";
  DynamicJsonDocument req(24000);
  if(deserializeJson(req,server.arg("plain"))||!req.is<JsonObject>()||!req["key"].is<const char*>()){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_config\"}");return;}
  String key=req["key"].as<String>();
  if(!fsReady){server.send(503,"application/json","{\"ok\":false,\"error\":\"storage_unavailable\"}");return;}
  if(key.length()==0||key.length()>64||!key.startsWith("sh_")||key=="sh_deleted_keys"){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_key\"}");return;}
  if(key.startsWith("sh_light_") && key.length()==10 && key[9]>='0' && key[9]<'0'+LIGHT_COUNT){
    server.send(409,"application/json","{\"ok\":false,\"error\":\"use_light_command\"}");return;
  }
  bool had=configStore.containsKey(key);String previous=getConfigString(key);
  bool hadDeletedKeys=configStore.containsKey("sh_deleted_keys");String oldDeletedKeys=getConfigString("sh_deleted_keys");
  const bool deleted=req["deleted"]==true;
  String value;bool committed=false;
  if(!deleted){
    if(!req["value"].is<const char*>()){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_value\"}");return;}
    value=req["value"].as<String>();
    if(value.length()>CONFIG_LIMIT){server.send(413,"application/json","{\"ok\":false,\"error\":\"value_too_large\"}");return;}
    // A repeated browser sync must not re-apply an already active scenario or
    // rewrite runtime state. The existing durable value is already confirmed.
    if(had && previous==value){server.send(200,"application/json","{\"ok\":true,\"saved\":true}");return;}
    req=DynamicJsonDocument(0); // value is owned; free request pool before scenario restoration
    committed=writeConfigKeyAndClearTombstone(key,value);
  }else {req=DynamicJsonDocument(0);committed=removeConfigKeyWithTombstone(key);}
  if(!committed){
    Serial.printf("[CONFIG] transaction failed key=%s deleted=%d\n",key.c_str(),deleted);
    String err=String("C_")+deltaStoreError;
    server.send(507,"application/json",String("{\"ok\":false,\"error\":\"")+err+"\"}");return;
  }
  // Light state and names are owned by explicit commands, never by a stale
  // browser config snapshot. Reject legacy light writes rather than replaying
  // an old ON/OFF state over a newer physical command.
  // A newly saved weekly light schedule replaces the countdown/override for
  // that same lamp. It is a user command, so an active scenario is released.
  if(!deleted&&key.startsWith("sh_light_schedules_")){
    String suffix=key.substring(String("sh_light_schedules_").length());
    if(suffix.length()==1&&suffix[0]>='0'&&suffix[0]<'0'+LIGHT_COUNT){
      int i=suffix.toInt();uint64_t oldTimer=lightTimerEnd[i];bool oldOverride=scheduleLightOverride[i];
      if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){
        restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();
        server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_release_failed\"}");return;
      }
      lightTimerEnd[i]=0;scheduleLightOverride[i]=false;
      if(!saveRuntime()){
        lightTimerEnd[i]=oldTimer;scheduleLightOverride[i]=oldOverride;
        if(scenarioReleasePending)rollbackPendingScenarioRelease();
        restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();saveRuntime();
        server.send(507,"application/json","{\"ok\":false,\"error\":\"schedule_runtime_write_failed\"}");return;
      }
      commitPendingScenarioRelease();
    }
  }
  // A newly saved cooler schedule supersedes the old cooler timer/repeat and
  // active temperature rule, then takes ownership on its next evaluation.
  if(!deleted&&key=="sh_cool_schedules"){
    uint64_t oldTimer=coolingTimerEnd,oldRepeatEnd=repeatPhaseEnd;
    bool oldRepeat=repeatEnabled,oldManual=manualCoolingOverride,oldAuto=autoEnabled,oldScheduleOverride=scheduleCoolOverride;
    String oldAutoId=autoActiveId,oldAutoConfig=getConfigString("sh_auto_cooling");bool hadAutoConfig=configStore.containsKey("sh_auto_cooling");
    if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){
      restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();
      server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_release_failed\"}");return;
    }
    if(!removeConfigKeyWithTombstone("sh_auto_cooling")){
      if(scenarioReleasePending)rollbackPendingScenarioRelease();
      restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();
      server.send(507,"application/json","{\"ok\":false,\"error\":\"tombstone_write_failed\"}");return;
    }
    autoEnabled=false;autoActiveId="";
    coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;manualCoolingOverride=false;scheduleCoolOverride=false;
    if(!saveRuntime()){
      restoreConfigStoreKey("sh_auto_cooling",hadAutoConfig,oldAutoConfig);
      autoEnabled=oldAuto;autoActiveId=oldAutoId;coolingTimerEnd=oldTimer;repeatEnabled=oldRepeat;repeatPhaseEnd=oldRepeatEnd;manualCoolingOverride=oldManual;scheduleCoolOverride=oldScheduleOverride;
      if(scenarioReleasePending)rollbackPendingScenarioRelease();
      restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();saveRuntime();
      server.send(507,"application/json","{\"ok\":false,\"error\":\"schedule_runtime_write_failed\"}");return;
    }
    commitPendingScenarioRelease();
  }
  if(key=="sh_auto_cooling"||key=="sh_auto_rules"){
    bool oldManual=manualCoolingOverride;loadAutoConfig();
    // Enabling/updating active temperature automation releases an old manual
    // lock. Disabling automation must not switch off a cooler the user selected.
    manualCoolingOverride=autoEnabled?false:oldManual;
    if(!saveRuntime()){
      manualCoolingOverride=oldManual;restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);
      saveConfigStore();loadAutoConfig();server.send(507,"application/json","{\"ok\":false,\"error\":\"runtime_write_failed\"}");return;
    }
    // Disabling temperature automation must not leave a cooler running forever
    // from the previous automatic decision. Other owners keep priority.
    if(!autoEnabled&&!scenarioBaselineValid&&!scheduleCoolState&&!repeatEnabled&&!coolingTimerEnd&&!manualCoolingOverride&&coolingMode!="off"){
      if(!setCooling("off",true)){
        restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();
        manualCoolingOverride=oldManual;loadAutoConfig();saveRuntime();
        server.send(507,"application/json","{\"ok\":false,\"error\":\"auto_shutdown_persist_failed\"}");return;
      }
    }else if(autoEnabled&&isfinite(ambientTemp))evaluateAuto();
  }
  // If an active weekly interval was removed or edited away, release its
  // ownership immediately while preserving any manual output override.
  if(key.startsWith("sh_light_schedules_")||key=="sh_cool_schedules"){
    uint64_t epoch=nowEpoch();
    if(epoch){
      time_t localEpoch=(time_t)epoch+(time_t)timezoneOffsetMinutes*60;tm t{};
      if(gmtime_r(&localEpoch,&t)){
        if(key.startsWith("sh_light_schedules_")){
          String suffix=key.substring(String("sh_light_schedules_").length());
          if(suffix.length()==1&&suffix[0]>='0'&&suffix[0]<='7'){
            int i=suffix.toInt();
            bool oldActive=anyScheduleRaw(previous,t,false);
            bool newActive=anyScheduleRaw(getConfigString(key),t,false);
            if(oldActive&&!newActive&&scheduleLightOverride[i]){
              bool oldState=scheduleLightState[i],oldOverride=scheduleLightOverride[i];
              scheduleLightState[i]=false;scheduleLightOverride[i]=false;
              if(!saveRuntime()){
                scheduleLightState[i]=oldState;scheduleLightOverride[i]=oldOverride;
                restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();
                server.send(507,"application/json","{\"ok\":false,\"error\":\"schedule_runtime_write_failed\"}");return;
              }
            }
          }
        }else{
          bool oldActive=anyScheduleRaw(previous,t,true);
          bool newActive=anyScheduleRaw(getConfigString(key),t,true);
          if(oldActive&&!newActive&&scheduleCoolOverride){
            bool oldState=scheduleCoolState,oldOverride=scheduleCoolOverride;
            scheduleCoolState=false;scheduleCoolOverride=false;
            // Keep manualCoolingOverride: the user's selected cooler mode remains authoritative.
            if(!saveRuntime()){
              scheduleCoolState=oldState;scheduleCoolOverride=oldOverride;
              restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);saveConfigStore();
              server.send(507,"application/json","{\"ok\":false,\"error\":\"schedule_runtime_write_failed\"}");return;
            }
          }
        }
      }
    }
  }
  if(key=="sh_scenarios_v2"&&!restoreScenarioIfDeleted()){
    // If output restoration could not be durably committed, restore the scenario
    // list itself so the active scenario remains addressable and retryable.
    restoreConfigStoreKey(key,had,previous);restoreConfigStoreKey("sh_deleted_keys",hadDeletedKeys,oldDeletedKeys);
    saveConfigStore();
    server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_restore_failed\"}");return;
  }
  server.send(200,"application/json","{\"ok\":true,\"saved\":true}");
}
void handleTime(){
  DynamicJsonDocument req(1024);
  if(deserializeJson(req,server.arg("plain"))||!req["epoch"].is<uint64_t>()){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_time_payload\"}");return;}
  int offset=req["offsetMinutes"]|0;
  if(offset < -840||offset>840){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_offset\"}");return;}
  uint64_t utcEpoch=req["epoch"].as<uint64_t>();
  if(utcEpoch<1700000000ULL||utcEpoch>4102444800ULL){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_epoch\"}");return;}
  const int oldOffset=timezoneOffsetMinutes;
  if(offset!=oldOffset){timePrefs.putInt("tzOffset",offset);if(timePrefs.getInt("tzOffset",oldOffset)!=offset){server.send(507,"application/json","{\"ok\":false,\"error\":\"timezone_storage_failed\"}");return;}}
  timeval tv{};tv.tv_sec=(time_t)utcEpoch;tv.tv_usec=0;
  if(settimeofday(&tv,nullptr)!=0){if(offset!=oldOffset)timePrefs.putInt("tzOffset",oldOffset);server.send(500,"application/json","{\"ok\":false,\"error\":\"system_clock_set_failed\"}");return;}
  timezoneOffsetMinutes=offset;timeValid=true;timeSource="phone";tempInvalidSince=0;
  server.send(200,"application/json","{\"ok\":true,\"source\":\"phone\",\"timezoneSaved\":true}");
}
static const char* scenarioFailure="S200";
bool applyScenarioById(const String& id,bool enable){
  scenarioFailure="S201";
  if(!fsReady||!id.length()||id.length()>80)return false;
  String raw=getConfigString("sh_scenarios_v2");scenarioFailure="S202";if(!raw.length())return false;
  DynamicJsonDocument doc(24000);scenarioFailure="S203";if(deserializeJson(doc,raw)||!doc.is<JsonArray>())return false;
  JsonArray arr=doc.as<JsonArray>();if(arr.size()==0)return false;
  JsonObject target;
  for(JsonObject x:arr){const char* sid=x["id"]|"";if(sid&&id==sid){target=x;break;}}
  scenarioFailure="S204";if(target.isNull())return false;
  if(enable&&target["enabled"]==true&&scenarioBaselineValid&&scenarioIdIsActive(id))return true;
  // Disabling is intentionally idempotent. The phone may hold a stale
  // enabled flag after a reconnect; an already-disabled scene is success,
  // not a rejected command that leaves the UI appearing permanently active.
  if(!enable&&target["enabled"]!=true&&!scenarioIdIsActive(id))return true;

  // Snapshot all mutable state before changing either configuration or outputs.
  bool oldLights[8],oldBaseLights[8],oldScheduleLights[8],oldScheduleOverrides[8];
  uint64_t oldLightTimers[8];
  for(int i=0;i<8;i++){oldLights[i]=lightOn[i];oldLightTimers[i]=lightTimerEnd[i];oldBaseLights[i]=scenarioBaselineLights[i];oldScheduleLights[i]=scheduleLightState[i];oldScheduleOverrides[i]=scheduleLightOverride[i];}
  String oldCool=coolingMode,oldBaseCool=scenarioBaselineCooling,oldIds=activeScenarioId;
  bool oldPump=pumpOn,oldBaseValid=scenarioBaselineValid,oldBaseManual=scenarioBaselineManualOverride,oldBasePump=scenarioBaselinePump,oldManual=manualCoolingOverride;
  bool oldAutoEnabled=autoEnabled;String oldAutoActiveId=autoActiveId;
  bool oldScheduleCool=scheduleCoolState,oldScheduleCoolOverride=scheduleCoolOverride;
  uint64_t oldCoolingTimer=coolingTimerEnd,oldRepeatEnd=repeatPhaseEnd;
  bool oldRepeatEnabled=repeatEnabled;
  String oldScenarios=getConfigString("sh_scenarios_v2");
  const char* automationKeys[8]={"sh_light_schedules_0","sh_light_schedules_1","sh_light_schedules_2","sh_light_schedules_3","sh_light_schedules_4","sh_light_schedules_5","sh_cool_schedules","sh_auto_cooling"};
  String oldAutomation[8];bool hadAutomation[8];
  for(int k=0;k<8;k++){hadAutomation[k]=configStore.containsKey(automationKeys[k]);oldAutomation[k]=getConfigString(automationKeys[k]);}

  if(enable){
    target["enabled"]=true;target.remove("_restore");JsonObject restore=target.createNestedObject("_restore");restore["version"]=6;
  }else{target["enabled"]=false;target.remove("_restore");}
  scenarioFailure="S205";if(doc.overflowed())return false;
  String next;if(!next.reserve(measureJson(doc))||serializeJson(doc,next)!=measureJson(doc))return false;
  scenarioFailure="S206";if(!configStoreCanFit("sh_scenarios_v2",next))return false;
  if(enable&&!scenarioBaselineValid){
    for(int i=0;i<8;i++)scenarioBaselineLights[i]=lightOn[i];
    scenarioBaselineCooling=coolingMode;scenarioBaselineManualOverride=manualCoolingOverride;scenarioBaselinePump=pumpOn;scenarioBaselineValid=true;
  }

  // Rebuild active IDs and the effective output state from the shared baseline.
  // This makes overlapping scenarios deterministic: disabling one never leaves
  // its values stuck on top of another scenario.
  activeScenarioId="";
  // Preserve schedule ownership markers while scenarios are active. This lets
  // the scheduler correctly resume an interval or turn it off after its end.
  for(int i=0;i<8;i++)lightOn[i]=scenarioBaselineLights[i];
  coolingMode=scenarioBaselineCooling;manualCoolingOverride=scenarioBaselineManualOverride;
  pumpOn=(coolingMode!="off")?true:scenarioBaselinePump;
  bool anyEnabled=false;
  for(JsonObject scene:arr){
    if(scene["enabled"]!=true)continue;
    const char* sid=scene["id"]|"";if(sid&&*sid)addActiveScenarioId(String(sid));
    anyEnabled=true;
    JsonArray states=scene["lights"].as<JsonArray>();
    for(int i=0;i<LIGHT_COUNT;i++){String v="keep";if(i<(int)states.size()&&states[i].is<const char*>())v=states[i].as<String>();if(v=="on")lightOn[i]=true;else if(v=="off")lightOn[i]=false;}
    String cm="keep";if(scene["cooling"].is<const char*>())cm=scene["cooling"].as<String>();
    if(cm=="off"||cm=="slow"||cm=="fast"){coolingMode=cm;manualCoolingOverride=true;pumpOn=(cm!="off");}
  }
  if(!anyEnabled){
    scenarioBaselineValid=false;scenarioBaselineManualOverride=false;scenarioBaselinePump=false;activeScenarioId="";
    manualCoolingOverride=oldBaseManual;pumpOn=(coolingMode!="off")?true:oldBasePump;
  }
  // All scene data needed for output composition is now copied into next.
  // Release the 24 KB parse pool before saveRuntime allocates its own documents.
  doc=DynamicJsonDocument(0);
  // Scenarios temporarily own the outputs. Countdown deadlines continue to
  // advance against the saved baseline; weekly schedules and temperature
  // automation remain stored and resume when scenario ownership ends.
  configStore["sh_scenarios_v2"]=next;
  scenarioFailure="S207";
  if(configStore.overflowed() || !saveRuntime()){
    for(int i=0;i<8;i++){lightOn[i]=oldLights[i];lightTimerEnd[i]=oldLightTimers[i];scenarioBaselineLights[i]=oldBaseLights[i];scheduleLightState[i]=oldScheduleLights[i];scheduleLightOverride[i]=oldScheduleOverrides[i];}
    coolingMode=oldCool;pumpOn=oldPump;coolingTimerEnd=oldCoolingTimer;repeatEnabled=oldRepeatEnabled;repeatPhaseEnd=oldRepeatEnd;
    scenarioBaselineValid=oldBaseValid;scenarioBaselineCooling=oldBaseCool;scenarioBaselineManualOverride=oldBaseManual;scenarioBaselinePump=oldBasePump;manualCoolingOverride=oldManual;activeScenarioId=oldIds;autoEnabled=oldAutoEnabled;autoActiveId=oldAutoActiveId;scheduleCoolState=oldScheduleCool;scheduleCoolOverride=oldScheduleCoolOverride;
    restoreConfigStoreKey("sh_scenarios_v2",true,oldScenarios);
    for(int k=0;k<8;k++)restoreConfigStoreKey(String(automationKeys[k]),hadAutomation[k],oldAutomation[k]);
    saveRuntime();return false;
  }
  sendAllLightModules(true);setCooling(coolingMode,false);setPump(pumpOn,false);return true;
}

// Count UTF-8 code points rather than bytes for Persian light names.
size_t deltaUtf8NameLength(const String& value){
  size_t n=0;for(size_t i=0;i<value.length();i++)if(((uint8_t)value[i]&0xC0)!=0x80)n++;return n;
}

struct DeltaCommandReplayEntry { String id; String response; uint32_t savedAt=0; };
static DeltaCommandReplayEntry deltaCommandReplay[16];
static uint8_t deltaCommandReplayNext=0;

void handleCommand(){
  DynamicJsonDocument q(2048);if(deserializeJson(q,server.arg("plain"))||!q.is<JsonObject>()){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_json\"}");return;}
  String requestId=q["_rid"]|"";
  if(requestId.length()>=12&&requestId.length()<=80){
    const uint32_t now=millis();
    for(auto &entry:deltaCommandReplay){
      if(entry.id==requestId && (uint32_t)(now-entry.savedAt)<120000){server.send(200,"application/json",entry.response);return;}
    }
  }else requestId="";
  String type=q["type"]|"";bool ok=false;
  if(!fsReady && type!="set_wifi" && type!="wifi_setup_done" && type!="set_light" && type!="set_cooling") {server.send(503,"application/json","{\"ok\":false,\"error\":\"storage_unavailable\"}");return;}
  if((type=="set_wifi"||type=="wifi_setup_done")&&!wifiPrefsReady){server.send(503,"application/json","{\"ok\":false,\"error\":\"wifi_nvs_unavailable\"}");return;}
  if(type=="set_light_name"){
    int i=q["index"]|-1;String candidate=q["name"]|"";candidate.trim();
    if(i>=0&&i<LIGHT_COUNT&&candidate.length()>0&&candidate.length()<=112 && deltaUtf8NameLength(candidate)<=28){
      // Runtime is the authoritative boot-time source for names. Commit the
      // rename once, rather than committing a second, independent light record.
      // No relay or scenario state is changed by a rename.
      String oldName=lightName[i];
      if(candidate==oldName){ok=true;}
      else{
        lightName[i]=candidate;
        if(saveLightNames())ok=true;
        else{
          lightName[i]=oldName;
          server.send(507,"application/json","{\"ok\":false,\"error\":\"light_name_save_failed\"}");return;
        }
      }
    }
  }
  else if(type=="set_light"){
    int i=q["index"]|-1;
    if(i>=0&&i<LIGHT_COUNT&&q["on"].is<bool>()){
      bool requested=q["on"].as<bool>();
      // Match the physical-key path: a failed scenario metadata write must
      // never reject a direct user light command. Release scenario ownership
      // in RAM and retry persistence in the background.
      if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){
        scenarioBaselineValid=false;scenarioBaselineManualOverride=false;
        scenarioBaselinePump=false;activeScenarioId="";runtimeDirty=true;
        saveRuntime();
      }
      bool oldOn=lightOn[i],oldOverride=scheduleLightOverride[i],oldScheduleState=scheduleLightState[i];
      uint64_t oldTimer=lightTimerEnd[i];String oldName=lightName[i],lightScheduleKey="sh_light_schedules_"+String(i),oldSchedule=getConfigString(lightScheduleKey);bool hadSchedule=configStore.containsKey(lightScheduleKey);
      // Manual control overrides the current interval, without deleting future schedules.
      scheduleLightOverride[i]=scheduleLightState[i];
      // Names are changed only by set_light_name; stale control tiles must not overwrite them.
      ok=applyLight(i,requested,true,true);
      if(!ok){
        lightOn[i]=oldOn;lightTimerEnd[i]=oldTimer;scheduleLightOverride[i]=oldOverride;scheduleLightState[i]=oldScheduleState;lightName[i]=oldName;

        saveLightConfig(i);if(!saveRuntime())runtimeDirty=true;sendLight(i,oldOn,true);
      }
    }
  }
  else if(type=="start_light_timer"){
    int i=q["index"]|-1;uint32_t sec=q["durationSec"]|0U;uint64_t now=nowEpoch();q=DynamicJsonDocument(0);
    if(i<0||i>=LIGHT_COUNT||sec==0||sec>86400){server.send(400,"application/json","{\"ok\":false,\"error\":\"T201\"}");return;}
    if(!now){server.send(409,"application/json","{\"ok\":false,\"error\":\"T202\"}");return;}
    if(i>=0&&i<LIGHT_COUNT&&sec>0&&sec<=86400&&now){
      if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){server.send(507,"application/json","{\"ok\":false,\"error\":\"T203\"}");return;}
      bool oldOverride=scheduleLightOverride[i],oldOn=lightOn[i];uint64_t oldEnd=lightTimerEnd[i];
      scheduleLightOverride[i]=scheduleLightState[i];lightOn[i]=true;lightTimerEnd[i]=now+sec;
      if(saveRuntime()){sendLight(i,true,true);commitPendingScenarioRelease();ok=true;}
      else{const String failure=deltaStoreError;scheduleLightOverride[i]=oldOverride;lightOn[i]=oldOn;lightTimerEnd[i]=oldEnd;if(scenarioReleasePending)rollbackPendingScenarioRelease();server.send(507,"application/json",String("{\"ok\":false,\"error\":\"T204_")+failure+"\"}");return;}
    }
  }
  else if(type=="cancel_light_timer"){int i=q["index"]|-1;if(i>=0&&i<LIGHT_COUNT){uint64_t old=lightTimerEnd[i];lightTimerEnd[i]=0;if(saveRuntime())ok=true;else lightTimerEnd[i]=old;}}
  else if(type=="set_cooling"){
    String mode=q["mode"]|"";
    if(mode=="off"||mode=="slow"||mode=="fast"){
      bool manual=q["manual"]|false;
      if(!manual&&(scenarioBaselineValid||scheduleCoolState||coolingTimerEnd||repeatEnabled||manualCoolingOverride)){server.send(409,"application/json","{\"ok\":false,\"error\":\"cooling_owned\"}");return;}
      if(manual&&scenarioBaselineValid&&!releaseScenarioForManualCommand()){
        // Match physical-key and manual-light priority: scenario metadata failure
        // must never swallow a direct cooler command. Drop runtime ownership and
        // retry persistence after the relay command is applied.
        scenarioBaselineValid=false;scenarioBaselineManualOverride=false;
        scenarioBaselinePump=false;activeScenarioId="";scenarioReleasePending=false;
        runtimeDirty=true;
      }
      if(manual)commitPendingScenarioRelease();
      String oldMode=coolingMode;bool oldPump=pumpOn,oldOverride=manualCoolingOverride,oldScheduleOverride=scheduleCoolOverride,oldRepeat=repeatEnabled,oldScheduleState=scheduleCoolState,oldAuto=autoEnabled;String oldAutoId=autoActiveId;
      uint64_t oldTimer=coolingTimerEnd,oldRepeatEnd=repeatPhaseEnd;String oldSchedule=getConfigString("sh_cool_schedules"),oldAutoConfig=getConfigString("sh_auto_cooling");bool hadSchedule=configStore.containsKey("sh_cool_schedules"),hadAutoConfig=configStore.containsKey("sh_auto_cooling");
      if(manual){
        String keys[2]={"sh_cool_schedules","sh_auto_cooling"};
        if(!removeConfigKeysWithTombstones(keys,2)){
          // Manual relay operation has priority over persistence of automation
          // metadata. Remove stale in-RAM entries and retry saving later.
          configStore.remove(keys[0].c_str());configStore.remove(keys[1].c_str());compactConfigStore();runtimeDirty=true;
        }
        coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;manualCoolingOverride=true;autoEnabled=false;autoActiveId="";scheduleCoolState=false;scheduleCoolOverride=true;
      }
      if(setCooling(mode,true))ok=true;
      else{
        coolingMode=oldMode;pumpOn=oldPump;manualCoolingOverride=oldOverride;scheduleCoolOverride=oldScheduleOverride;scheduleCoolState=oldScheduleState;coolingTimerEnd=oldTimer;repeatEnabled=oldRepeat;repeatPhaseEnd=oldRepeatEnd;autoEnabled=oldAuto;autoActiveId=oldAutoId;
        restoreConfigStoreKey("sh_cool_schedules",hadSchedule,oldSchedule);restoreConfigStoreKey("sh_auto_cooling",hadAutoConfig,oldAutoConfig);saveConfigStore();
        setCooling(oldMode,false);pumpOn=oldPump;if(oldMode=="off")writeRelay(PUMP_PIN,oldPump);
      }
    }
  }
  else if(type=="start_cooling_timer"){uint32_t sec=q["durationSec"]|0U;String mode=q["mode"]|"slow";uint64_t now=nowEpoch();q=DynamicJsonDocument(0);if(sec&&sec<=86400&&now&&(mode=="slow"||mode=="fast")){if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_release_failed\"}");return;}String oldSchedule=getConfigString("sh_cool_schedules"),oldAutoConfig=getConfigString("sh_auto_cooling"),oldMode=coolingMode;bool hadSchedule=configStore.containsKey("sh_cool_schedules"),hadAutoConfig=configStore.containsKey("sh_auto_cooling");uint64_t old=coolingTimerEnd,oldRepeatEnd=repeatPhaseEnd;bool oldO=manualCoolingOverride,oldRepeat=repeatEnabled,oldAuto=autoEnabled,oldPump=pumpOn,oldScheduleState=scheduleCoolState,oldScheduleOverride=scheduleCoolOverride;String oldAutoId=autoActiveId;String keys[2]={"sh_cool_schedules","sh_auto_cooling"};if(!removeConfigKeysWithTombstones(keys,2)){if(scenarioReleasePending)rollbackPendingScenarioRelease();server.send(507,"application/json","{\"ok\":false,\"error\":\"tombstone_write_failed\"}");return;}autoEnabled=false;autoActiveId="";scheduleCoolState=false;scheduleCoolOverride=true;coolingTimerEnd=now+sec;repeatEnabled=false;repeatPhaseEnd=0;manualCoolingOverride=true;if(setCooling(mode,true))ok=true;else{restoreConfigStoreKey("sh_cool_schedules",hadSchedule,oldSchedule);restoreConfigStoreKey("sh_auto_cooling",hadAutoConfig,oldAutoConfig);saveConfigStore();coolingTimerEnd=old;repeatEnabled=oldRepeat;repeatPhaseEnd=oldRepeatEnd;manualCoolingOverride=oldO;autoEnabled=oldAuto;autoActiveId=oldAutoId;scheduleCoolState=oldScheduleState;scheduleCoolOverride=oldScheduleOverride;setCooling(oldMode,false);pumpOn=oldPump;writeRelay(PUMP_PIN,oldPump);saveRuntime();}}}
  else if(type=="cancel_cooling_timer"){uint64_t old=coolingTimerEnd;coolingTimerEnd=0;if(saveRuntime())ok=true;else coolingTimerEnd=old;}
  else if(type=="start_cooling_repeat"){uint32_t a=q["onDurationSec"]|0U,b=q["offDurationSec"]|0U;String mode=q["mode"]|"slow";uint64_t now=nowEpoch();q=DynamicJsonDocument(0);if(a&&b&&a<=86400&&b<=86400&&now&&(mode=="slow"||mode=="fast")){if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_release_failed\"}");return;}String oldSchedule=getConfigString("sh_cool_schedules"),oldAutoConfig=getConfigString("sh_auto_cooling"),oldCool=coolingMode;bool hadSchedule=configStore.containsKey("sh_cool_schedules"),hadAutoConfig=configStore.containsKey("sh_auto_cooling");uint32_t oldOn=repeatOnSec,oldOff=repeatOffSec;String oldMode=repeatMode,oldPhase=repeatPhase;uint64_t oldEnd=repeatPhaseEnd,oldTimer=coolingTimerEnd;bool oldEnabled=repeatEnabled,oldOverride=manualCoolingOverride,oldAuto=autoEnabled,oldPump=pumpOn,oldScheduleState=scheduleCoolState,oldScheduleOverride=scheduleCoolOverride;String oldAutoId=autoActiveId;String keys[2]={"sh_cool_schedules","sh_auto_cooling"};if(!removeConfigKeysWithTombstones(keys,2)){if(scenarioReleasePending)rollbackPendingScenarioRelease();server.send(507,"application/json","{\"ok\":false,\"error\":\"tombstone_write_failed\"}");return;}autoEnabled=false;autoActiveId="";scheduleCoolState=false;scheduleCoolOverride=true;repeatOnSec=a;repeatOffSec=b;repeatMode=mode;repeatPhase="on";repeatPhaseEnd=now+a;repeatEnabled=true;coolingTimerEnd=0;manualCoolingOverride=true;if(setCooling(mode,true))ok=true;else{restoreConfigStoreKey("sh_cool_schedules",hadSchedule,oldSchedule);restoreConfigStoreKey("sh_auto_cooling",hadAutoConfig,oldAutoConfig);saveConfigStore();repeatOnSec=oldOn;repeatOffSec=oldOff;repeatMode=oldMode;repeatPhase=oldPhase;repeatPhaseEnd=oldEnd;repeatEnabled=oldEnabled;coolingTimerEnd=oldTimer;manualCoolingOverride=oldOverride;autoEnabled=oldAuto;autoActiveId=oldAutoId;scheduleCoolState=oldScheduleState;scheduleCoolOverride=oldScheduleOverride;setCooling(oldCool,false);pumpOn=oldPump;writeRelay(PUMP_PIN,oldPump);saveRuntime();}}}
  else if(type=="cancel_cooling_repeat"){
    if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_release_failed\"}");return;}
    bool old=repeatEnabled,oldAuto=autoEnabled;uint64_t oldEnd=repeatPhaseEnd,oldTimer=coolingTimerEnd;
    bool oldOverride=manualCoolingOverride,oldScheduleState=scheduleCoolState,oldScheduleOverride=scheduleCoolOverride,oldPump=pumpOn;
    String oldMode=coolingMode,oldSchedule=getConfigString("sh_cool_schedules"),oldAutoConfig=getConfigString("sh_auto_cooling"),oldAutoId=autoActiveId;
    bool hadSchedule=configStore.containsKey("sh_cool_schedules"),hadAutoConfig=configStore.containsKey("sh_auto_cooling");
    String keys[2]={"sh_cool_schedules","sh_auto_cooling"};if(!removeConfigKeysWithTombstones(keys,2)){if(scenarioReleasePending)rollbackPendingScenarioRelease();server.send(507,"application/json","{\"ok\":false,\"error\":\"tombstone_write_failed\"}");return;}autoEnabled=false;autoActiveId="";
    scheduleCoolState=false;scheduleCoolOverride=true;repeatEnabled=false;repeatPhaseEnd=0;coolingTimerEnd=0;manualCoolingOverride=true;
    if(setCooling("off",true))ok=true;
    else{
      restoreConfigStoreKey("sh_cool_schedules",hadSchedule,oldSchedule);restoreConfigStoreKey("sh_auto_cooling",hadAutoConfig,oldAutoConfig);saveConfigStore();
      repeatEnabled=old;repeatPhaseEnd=oldEnd;coolingTimerEnd=oldTimer;manualCoolingOverride=oldOverride;autoEnabled=oldAuto;autoActiveId=oldAutoId;
      scheduleCoolState=oldScheduleState;scheduleCoolOverride=oldScheduleOverride;setCooling(oldMode,false);pumpOn=oldPump;writeRelay(PUMP_PIN,oldPump);saveRuntime();
    }
  }
  else if(type=="set_pump"){
    if(!q["on"].is<bool>()){server.send(400,"application/json","{\"ok\":false,\"error\":\"bad_pump_value\"}");return;}
    bool requested=q["on"].as<bool>();if(!requested&&coolingMode!="off"){server.send(409,"application/json","{\"ok\":false,\"error\":\"pump_required_while_cooling\"}");return;}
    if(scenarioBaselineValid&&!releaseScenarioForManualCommand()){server.send(507,"application/json","{\"ok\":false,\"error\":\"scenario_release_failed\"}");return;}
    String oldSchedule=getConfigString("sh_cool_schedules"),oldAutoConfig=getConfigString("sh_auto_cooling");bool hadSchedule=configStore.containsKey("sh_cool_schedules"),hadAutoConfig=configStore.containsKey("sh_auto_cooling");bool oldManual=manualCoolingOverride,oldAuto=autoEnabled,oldScheduleState=scheduleCoolState,oldScheduleOverride=scheduleCoolOverride;String oldAutoId=autoActiveId;uint64_t oldTimer=coolingTimerEnd,oldRepeatEnd=repeatPhaseEnd;bool oldRepeat=repeatEnabled,oldPump=pumpOn;
    String keys[2]={"sh_cool_schedules","sh_auto_cooling"};if(!removeConfigKeysWithTombstones(keys,2)){if(scenarioReleasePending)rollbackPendingScenarioRelease();server.send(507,"application/json","{\"ok\":false,\"error\":\"tombstone_write_failed\"}");return;}
    manualCoolingOverride=true;coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;autoEnabled=false;autoActiveId="";scheduleCoolState=false;scheduleCoolOverride=true;
    ok=setPump(requested,true);if(!ok){pumpOn=oldPump;manualCoolingOverride=oldManual;autoEnabled=oldAuto;autoActiveId=oldAutoId;scheduleCoolState=oldScheduleState;scheduleCoolOverride=oldScheduleOverride;coolingTimerEnd=oldTimer;repeatEnabled=oldRepeat;repeatPhaseEnd=oldRepeatEnd;restoreConfigStoreKey("sh_cool_schedules",hadSchedule,oldSchedule);restoreConfigStoreKey("sh_auto_cooling",hadAutoConfig,oldAutoConfig);saveConfigStore();saveRuntime();setPump(oldPump,false);}
  }
  else if(type=="apply_scenario"||type=="disable_scenario"){
    String id=q["id"]|"";q=DynamicJsonDocument(0);ok=applyScenarioById(id,type=="apply_scenario");
    if(!ok){String error=String("{\"ok\":false,\"error\":\"")+scenarioFailure+"\"}";server.send(409,"application/json",error);return;}
  }
  else if(type=="set_api_password"){
    // Installer rotates the shared factory API password to a cryptographically
    // random 256-bit per-device secret before creating the customer pairing link.
    String next=q["password"]|"";bool valid=(next.length()==64);
    for(size_t i=0;i<next.length()&&valid;i++){char c=next[i];if(!((c>='0'&&c<='9')||(c>='a'&&c<='f')||(c>='A'&&c<='F')))valid=false;}
    if(valid){String old=authPrefs.getString("apiPass",AP_PASSWORD);authPrefs.putString("apiPass",next);if(authPrefs.getString("apiPass","")==next){apiPassword=next;ok=true;}else{authPrefs.putString("apiPass",old);}}
  }
  else if(type=="set_wifi"){
    String mode=q["mode"]|"",ssid=q["ssid"]|"",pass=q["password"]|"";
    String oldMode=wifiPrefs.getString("mode","ap"),oldSsid=wifiPrefs.getString("ssid",""),oldPass=wifiPrefs.getString("pass","");
    // Blank password means "keep the saved password" only when retaining the
    // same home SSID. A different SSID may intentionally be an open network.
    if(mode=="home"&&ssid==oldSsid&&pass.length()==0)pass=oldPass;
    const bool passwordValid=(pass.length()==0||(pass.length()>=8&&pass.length()<=63));
    if((mode=="ap"||mode=="home")&&ssid.length()<=32&&pass.length()<=63&&passwordValid&&(mode!="home"||ssid.length())){
      bool oldDone=wifiPrefs.getBool("setupDone",false);
      wifiPrefs.putString("mode",mode);wifiPrefs.putString("ssid",ssid);wifiPrefs.putString("pass",pass);wifiPrefs.putBool("setupDone",true);
      bool stored=wifiPrefs.getString("mode","")==mode&&wifiPrefs.getString("ssid","")==ssid&&wifiPrefs.getString("pass","")==pass&&wifiPrefs.getBool("setupDone",false);
      if(stored){wifiMode=mode;wifiSsid=ssid;wifiPassword=pass;wifiSetupDone=true;pendingWifiApply=true;wifiApplyAt=millis()+900;ok=true;}
      else{wifiPrefs.putString("mode",oldMode);wifiPrefs.putString("ssid",oldSsid);wifiPrefs.putString("pass",oldPass);wifiPrefs.putBool("setupDone",oldDone);}
    }
  }
  else if(type=="set_tunnel_token"){
    // Backward-compatible token-only setup for existing installations.
    String token=q["token"]|"";bool valid=(token.length()==48);
    for(size_t i=0;i<token.length()&&valid;i++){char c=token[i];if(!((c>='0'&&c<='9')||(c>='a'&&c<='f')||(c>='A'&&c<='F')))valid=false;}
    if(valid){tunnelPrefs.putString("token",token);if(tunnelPrefs.getString("token","")==token){tunnelToken=token;pendingSystemRestart=true;systemRestartAt=millis()+1800;ok=true;}}
  }
  else if(type=="set_tunnel_config"){
    String token=q["token"]|"",url=q["url"]|"";
    bool tokenValid=(token.length()==48);
    for(size_t i=0;i<token.length()&&tokenValid;i++){char c=token[i];if(!((c>='0'&&c<='9')||(c>='a'&&c<='f')||(c>='A'&&c<='F')))tokenValid=false;}
    bool urlValid=url.length()>=9&&url.length()<=200&&url.startsWith("https://")&&url.indexOf(' ')==-1&&url.indexOf('\r')==-1&&url.indexOf('\n')==-1&&url.indexOf('@')==-1;
    if(tokenValid&&urlValid){
      String oldToken=tunnelPrefs.getString("token","");String oldUrl=tunnelPrefs.getString("url","");
      tunnelPrefs.putString("token",token);tunnelPrefs.putString("url",url);
      bool stored=tunnelPrefs.getString("token","")==token&&tunnelPrefs.getString("url","")==url;
      if(stored){tunnelToken=token;configuredTunnelUrl=url;pendingSystemRestart=true;systemRestartAt=millis()+1800;ok=true;}
      else{tunnelPrefs.putString("token",oldToken);tunnelPrefs.putString("url",oldUrl);}
    }
  }
  else if(type=="clear_tunnel_token"){
    tunnelPrefs.remove("token");tunnelPrefs.remove("url");if(tunnelPrefs.getString("token","").length()==0&&tunnelPrefs.getString("url","").length()==0){tunnelToken="";configuredTunnelUrl="";pendingSystemRestart=true;systemRestartAt=millis()+1800;ok=true;}
  }
  else if(type=="wifi_setup_done"){wifiPrefs.putBool("setupDone",true);if(wifiPrefs.getBool("setupDone",false)){wifiSetupDone=true;ok=true;}}
  if(ok)commitPendingScenarioRelease();else rollbackPendingScenarioRelease();
  if(ok){
    const char* response="{\"ok\":true,\"saved\":true}";
    if(requestId.length()){
      DeltaCommandReplayEntry &entry=deltaCommandReplay[deltaCommandReplayNext++%16];
      entry.id=requestId;entry.response=response;entry.savedAt=millis();
    }
    server.send(200,"application/json",response);
  }
  else if(runtimeDirty)server.send(507,"application/json","{\"ok\":false,\"error\":\"storage_write_failed\"}");
  else server.send(400,"application/json","{\"ok\":false,\"error\":\"invalid_command\"}");
}
// Non-blocking Wi-Fi scan. This is important because hosted HTTPS pages
// probe the local device with a short timeout before trying the tunnel.
// A scan must therefore return immediately and be polled until complete.
static bool deltaWifiScanActive=false;
static uint32_t deltaWifiScanStartedAt=0;
static uint8_t deltaWifiScanRetries=0;
static void sendWifiScanPending(){
  DynamicJsonDocument d(128);d["scanning"]=true;d["networks"].to<JsonArray>();sendJson(200,d);
}
static void sendWifiScanFailure(const char* reason,int code=503){
  DynamicJsonDocument d(192);d["scanning"]=false;d["error"]=reason;d["networks"].to<JsonArray>();sendJson(code,d);
}
static void sendWifiScanResults(int count){
  DynamicJsonDocument d(32768);JsonArray a=d.createNestedArray("networks");
  for(int i=0;i<count;i++){
    JsonObject x=a.createNestedObject();String ssid=WiFi.SSID(i);
    x["ssid"]=ssid;x["hidden"]=ssid.length()==0;x["rssi"]=WiFi.RSSI(i);
    x["secure"]=WiFi.encryptionType(i)!=WIFI_AUTH_OPEN;x["channel"]=WiFi.channel(i);
  }
  WiFi.scanDelete();deltaWifiScanActive=false;deltaWifiScanRetries=0;
  if(d.overflowed()){sendWifiScanFailure("wifi_scan_result_overflow",507);return;}
  d["scanning"]=false;sendJson(200,d);
}
void handleWifiScan(){
  int result=WiFi.scanComplete();
  if(!deltaWifiScanActive){
    if(result==WIFI_SCAN_RUNNING){deltaWifiScanActive=true;deltaWifiScanStartedAt=millis();}
    else{
      WiFi.scanDelete();
      result=WiFi.scanNetworks(true,true,false,120);
      if(result==WIFI_SCAN_RUNNING){deltaWifiScanActive=true;deltaWifiScanStartedAt=millis();sendWifiScanPending();return;}
      if(result>=0){sendWifiScanResults(result);return;}
      if(deltaWifiScanRetries++==0){WiFi.scanDelete();result=WiFi.scanNetworks(true,true,false,120);if(result==WIFI_SCAN_RUNNING){deltaWifiScanActive=true;deltaWifiScanStartedAt=millis();sendWifiScanPending();return;}if(result>=0){sendWifiScanResults(result);return;}}
      deltaWifiScanRetries=0;sendWifiScanFailure("wifi_scan_start_failed");return;
    }
  }
  result=WiFi.scanComplete();
  if(result==WIFI_SCAN_RUNNING){
    if((uint32_t)(millis()-deltaWifiScanStartedAt)>30000){esp_wifi_scan_stop();WiFi.scanDelete();deltaWifiScanActive=false;deltaWifiScanRetries=0;sendWifiScanFailure("wifi_scan_timeout",504);return;}
    sendWifiScanPending();return;
  }
  if(result==WIFI_SCAN_FAILED){
    WiFi.scanDelete();deltaWifiScanActive=false;
    if(deltaWifiScanRetries++==0){result=WiFi.scanNetworks(true,true,false,120);if(result==WIFI_SCAN_RUNNING){deltaWifiScanActive=true;deltaWifiScanStartedAt=millis();sendWifiScanPending();return;}if(result>=0){sendWifiScanResults(result);return;}}
    deltaWifiScanRetries=0;sendWifiScanFailure("wifi_scan_failed");return;
  }
  if(result>=0){sendWifiScanResults(result);return;}
  deltaWifiScanActive=false;deltaWifiScanRetries=0;WiFi.scanDelete();sendWifiScanFailure("wifi_scan_unknown_state");
}

// Change only the station interface; never restart the setup AP or HTTP server.
void applySavedStationCredentials(){
  // Keep WIFI_AP_STA and the setup AP untouched. Start one station association
  // using the credentials just verified in Preferences; do not disconnect the AP.
  wifiRetryPending=false;wifiRetryDelayMs=5000;
  if(wifiMode=="home"&&wifiSsid.length()) beginHomeWifiConnection(true);
  else { WiFi.disconnect(false,false); lastWifiRetry=millis(); }
}

void startNetwork(){
  WiFi.onEvent(onDeltaWiFiEvent);
  WiFi.persistent(false);
  WiFi.setSleep(false);
  // Keep the setup AP and station enabled together.
  WiFi.mode(WIFI_AP_STA);
  if(strlen(AP_PASSWORD)>=8)WiFi.softAP(AP_SSID,AP_PASSWORD);else WiFi.softAP(AP_SSID);
  if(wifiMode=="home"&&wifiSsid.length()) beginHomeWifiConnection(false);
}

// Publish a stable mDNS name on the home LAN and start the outbound HTTPS tunnel.
// The tunnel is optional: local AP/LAN control remains available without it.
void serviceTunnelAndMdns(){
  // mDNS belongs to the current STA lease. Tear it down on disconnect or IP
  // change so browsers do not keep resolving an obsolete LAN address.
  static uint32_t lastMdnsAttempt=0;
  static String mdnsBoundIp="";
  const bool staConnected=(WiFi.status()==WL_CONNECTED);
  const String currentStaIp=staConnected?WiFi.localIP().toString():String("");
  if(!staConnected){
    if(deltaMdnsStarted){MDNS.end();deltaMdnsStarted=false;}
    mdnsBoundIp="";
  } else {
    if(deltaMdnsStarted && mdnsBoundIp.length() && mdnsBoundIp!=currentStaIp){
      MDNS.end();deltaMdnsStarted=false;mdnsBoundIp="";
    }
    if(!deltaMdnsStarted && (uint32_t)(millis()-lastMdnsAttempt)>=1500UL){
      lastMdnsAttempt=millis();
      deltaMdnsStarted=MDNS.begin("delta-home");
      if(deltaMdnsStarted){MDNS.addService("http","tcp",80);mdnsBoundIp=currentStaIp;}
    }
  }
  // Pinscope starts once in setup() and manages its own outbound connection/retries.
  // Keep the legacy SuperDMZ tunnel available only for installations that already configured it.
  const int pinscopeStateValue=(int)pinscope_state();
  const bool pinscopeOnline=(pinscopeStateValue==(int)PINSCOPE_ONLINE);
  const bool pinscopeTerminalFailure=(!pinscopeStarted || pinscopeStateValue==(int)PINSCOPE_REJECTED || pinscopeStateValue==(int)PINSCOPE_STOPPED);
  if(!staConnected || pinscopeOnline){
    pinscopeConnectingSince=0;
    pinscopeConnectingClockStarted=false;
    pinscopeStalled=false;
  } else if(!pinscopeConnectingClockStarted){
    pinscopeConnectingSince=millis();
    pinscopeConnectingClockStarted=true;
    pinscopeStalled=false;
  }
  // A successful pinscope_start() only means the library accepted the request.
  // If it remains CONNECTING for 120 seconds after Wi-Fi is up, allow the
  // already-configured SuperDMZ tunnel to take over instead of waiting forever.
  pinscopeStalled=(staConnected && pinscopeConnectingClockStarted &&
      pinscopeStateValue==(int)PINSCOPE_CONNECTING &&
      (uint32_t)(millis()-pinscopeConnectingSince)>=120000UL);
  const bool pinscopeNeedsLegacyFallback=(pinscopeTerminalFailure || pinscopeStalled);
  if(staConnected && pinscopeNeedsLegacyFallback && tunnelToken.length()==48 &&
      !deltaTunnelStarted && (uint32_t)(millis()-tunnelRetryAt)>=10000UL){
    tunnelRetryAt=millis();
    deltaTunnelStarted=deltaTunnel.begin(tunnelToken.c_str(),80);
    Serial.printf("[DELTA] SuperDMZ fallback start: %s; Pinscope state=%d\n",deltaTunnelStarted?"accepted":"retry",pinscopeStateValue);
  }
  if(deltaTunnelStarted)deltaTunnel.loop();
}

// Start SNTP after the saved home Wi-Fi reconnects. configTime is non-blocking;
// the ESP32 keeps time while powered and SNTP periodically corrects drift.
// The configured offset is applied by evaluateSchedules(), not to the UTC clock.
void serviceTimeSync(){
  if(ntpSyncEvent){ntpSyncEvent=false;timeValid=true;timeSource="ntp";}
  if(WiFi.status()!=WL_CONNECTED)return;
  // Initialize SNTP only once. The ESP32 SNTP client retries and periodically
  // refreshes time itself, including after a temporary Wi-Fi interruption.
  if(!ntpConfigured){
    sntp_set_time_sync_notification_cb(onNtpTimeSync);
    configTime(0,0,"pool.ntp.org","time.google.com","time.cloudflare.com");
    ntpConfigured=true;
  }
  const time_t raw=time(nullptr);
  if(raw>=1700000000LL && raw<=4102444800LL){
    if(!timeValid)timeSource="ntp";
    timeValid=true;
  }
}
