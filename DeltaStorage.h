#pragma once
// Durable configuration and runtime persistence module

String getConfigString(const String& key);
// Last storage failure for the current synchronous HTTP transaction.
const char* deltaStoreError="none";
// ArduinoJson 6 garbageCollect() allocates a second full-capacity pool.
// On WROOM this can fail even with ample space for the actual JSON.
// Compact via a serialized snapshot instead; no JsonObject handles may
// survive this operation. All callers operate on the root by key.
bool compactConfigStore(){
  if(configStore.overflowed()){deltaStoreError="D301";return false;}
  // An empty ArduinoJson document has a null root, not an object.
  // The store is always an object, including before its first key.
  if(configStore.isNull()) configStore.to<JsonObject>();
  if(!configStore.is<JsonObject>()){deltaStoreError="D312";return false;}
  String snapshot;
  size_t expected=measureJson(configStore);
  if(!snapshot.reserve(expected)||serializeJson(configStore,snapshot)!=expected){deltaStoreError="D302";return false;}
  configStore.clear();
  DeserializationError e=deserializeJson(configStore,snapshot);
  if(e||!configStore.is<JsonObject>()||configStore.overflowed()){deltaStoreError="D303";return false;}
  return true;
}
// Capacity checks must not delete the live value. Callers may abort after
// this check, and ArduinoJson's pool does not reclaim replaced strings.
bool configStoreCanFit(const String& key,const String& value){
  if(configStore.overflowed()){deltaStoreError="D301";return false;}
  const size_t need=value.length()+1+key.length()+40;
  size_t cap=configStore.capacity(), used=configStore.memoryUsage();
  if(cap>=used && cap-used>=need)return true;
  if(cap && !compactConfigStore())return false;
  cap=configStore.capacity();used=configStore.memoryUsage();
  if(cap>=used && cap-used>=need)return true;
  // Grow only on demand. Never destroy the live document on allocation failure.
  String snapshot;
  if(cap && (serializeJson(configStore,snapshot)==0 || !snapshot.length())){deltaStoreError="D302";return false;}
  size_t target=cap?cap*2:32768;
  size_t minimum=used+need+1024;
  if(target<minimum)target=minimum;
  const size_t limit=131072;
  while(target>=minimum && target<=limit){
    DynamicJsonDocument candidate(target);
    if(candidate.capacity()>=minimum){
      bool ok=true;
      if(snapshot.length()){
        auto err=deserializeJson(candidate,snapshot);
        ok=!err && candidate.is<JsonObject>() && !candidate.overflowed();
      }else candidate.to<JsonObject>();
      if(ok && candidate.capacity()-candidate.memoryUsage()>=need){
        configStore=std::move(candidate);
        Serial.printf("[STORE] resized capacity=%u used=%u key=%s\n",(unsigned)configStore.capacity(),(unsigned)configStore.memoryUsage(),key.c_str());
        return true;
      }
    }
    if(target==minimum)break;
    target=minimum;
  }
  Serial.printf("[STORE] pool capacity key=%s used=%u capacity=%u need=%u freeHeap=%u largest=%u\n",key.c_str(),(unsigned)used,(unsigned)cap,(unsigned)need,(unsigned)ESP.getFreeHeap(),(unsigned)ESP.getMaxAllocHeap());
  deltaStoreError="D304";return false;
}
bool updateDeletedConfigKey(const String& key,bool deleted){
  // A present but malformed tombstone list is an integrity failure. Never
  // silently replace it with an empty list: doing so can resurrect old phone data.
  const bool hadList=configStore.containsKey("sh_deleted_keys");
  String raw=getConfigString("sh_deleted_keys");
  DynamicJsonDocument d(4096);
  if(hadList){
    if(!raw.length())return false;
    DeserializationError err=deserializeJson(d,raw);
    if(err||!d.is<JsonArray>())return false;
  }else d.to<JsonArray>();
  JsonArray arr=d.as<JsonArray>();
  bool found=false;
  for(JsonVariant v:arr){
    if(!v.is<const char*>())return false;
    if(key==v.as<String>())found=true;
  }
  if(deleted&&!found)arr.add(key);
  if(!deleted){for(int i=(int)arr.size()-1;i>=0;i--)if(key==arr[i].as<String>())arr.remove(i);}
  if(d.overflowed())return false;
  if(!arr.size()){
    if(hadList){configStore.remove("sh_deleted_keys");compactConfigStore();}
    return !configStore.overflowed();
  }
  String out;
  if(serializeJson(d,out)==0||!out.length())return false;
  if(!configStoreCanFit("sh_deleted_keys",out))return false;
  configStore["sh_deleted_keys"]=out;
  return !configStore.overflowed();
}
bool saveConfigStore();
bool restoreConfigDocumentSnapshot(const String& snapshot){
  configStore.clear();
  DeserializationError err=deserializeJson(configStore,snapshot);
  return !err&&configStore.is<JsonObject>()&&!configStore.overflowed();
}
bool removeConfigKeysWithTombstones(const String* keys,size_t count){
  // Commit tombstones and source-key removals as one durable generation.
  String backup;
  if(serializeJson(configStore,backup)==0||!backup.length())return false;
  for(size_t i=0;i<count;i++){
    if(!keys[i].length()||keys[i]=="sh_deleted_keys"||!updateDeletedConfigKey(keys[i],true)){
      restoreConfigDocumentSnapshot(backup);return false;
    }
    configStore.remove(keys[i].c_str());
  }
  compactConfigStore();
  if(!configStore.overflowed()&&saveConfigStore())return true;
  restoreConfigDocumentSnapshot(backup);
  return false;
}
bool removeConfigKeyWithTombstone(const String& key){return removeConfigKeysWithTombstones(&key,1);}
bool clearConfigKeyTombstone(const String& key){return updateDeletedConfigKey(key,false);}
void restoreConfigStoreKey(const String& key,bool had,const String& value){
  configStore.remove(key.c_str());compactConfigStore();
  if(had){configStore[key]=value;if(key!="sh_deleted_keys")clearConfigKeyTombstone(key);}
}
bool writeConfigKeyAndClearTombstone(const String& key,const String& value){
  String backup;
  if(serializeJson(configStore,backup)==0||!backup.length())return false;
  if(!configStoreCanFit(key,value)){restoreConfigDocumentSnapshot(backup);return false;}
  configStore[key]=value;
  if(configStore.containsKey("sh_deleted_keys")&&!clearConfigKeyTombstone(key)){
    restoreConfigDocumentSnapshot(backup);return false;
  }
  if(!configStore.overflowed()&&saveConfigStore())return true;
  restoreConfigDocumentSnapshot(backup);return false;
}
bool saveConfigStore();
bool saveConfigStore(){
  if(!fsReady){deltaStoreError="D305";Serial.println("[STORE] filesystem not mounted");return false;}
  // Compact before checking capacity: repeated key replacement/removal in
  // ArduinoJson 6 otherwise leaves unreachable allocations in the pool.
  // Serialization does not require compaction; reclaim only when needed.

  if(configStore.overflowed()){deltaStoreError="D301";Serial.println("[STORE] JSON pool overflow");return false;}
  File f=LittleFS.open("/config.tmp","w"); if(!f){deltaStoreError="D306";Serial.println("[STORE] open config.tmp failed");return false;}
  size_t expected=measureJson(configStore); size_t n=serializeJson(configStore,f); f.flush(); size_t actual=f.size(); f.close(); if(!n||n!=expected||actual!=expected){deltaStoreError="D307";Serial.printf("[STORE] short write expected=%u written=%u size=%u\n",(unsigned)expected,(unsigned)n,(unsigned)actual);return false;}
  LittleFS.remove("/config.bak");
  if(LittleFS.exists("/config.json")&&!LittleFS.rename("/config.json","/config.bak")){deltaStoreError="D308";Serial.println("[STORE] backup rename failed");return false;}
  if(!LittleFS.rename("/config.tmp","/config.json")){
    deltaStoreError="D309";Serial.println("[STORE] commit rename failed");
    if(LittleFS.exists("/config.bak"))LittleFS.rename("/config.bak","/config.json");
    return false;
  }
  LittleFS.remove("/config.bak");
  // ArduinoJson 6 uses a monotonic pool: remove()/replacement do not reclaim
  // old allocations. Reclaim on demand in configStoreCanFit().
  return true;
}
void loadConfigStore(){
  configStore.clear(); configStore.to<JsonObject>(); if(!fsReady)return;
  if(!LittleFS.exists("/config.json")&&LittleFS.exists("/config.bak"))LittleFS.rename("/config.bak","/config.json");
  if(!LittleFS.exists("/config.json"))return;
  File f=LittleFS.open("/config.json","r"); if(!f)return;
  auto e=deserializeJson(configStore,f); f.close();
  if(e||!configStore.is<JsonObject>()){
    configStore.clear();
    if(LittleFS.exists("/config.bak")){
      File b=LittleFS.open("/config.bak","r");
      if(b){auto be=deserializeJson(configStore,b);b.close();
        if(be||!configStore.is<JsonObject>()){configStore.clear();configStore.to<JsonObject>();}
        else{LittleFS.remove("/config.json");LittleFS.rename("/config.bak","/config.json");}
      }
    }
    if(configStore.isNull())configStore.to<JsonObject>();
  }
}
String getConfigString(const String& key){if(!configStore.containsKey(key))return "";const char* p=configStore[key];return p?String(p):String("");}
void loadLightConfig(){for(int i=0;i<8;i++){String raw=getConfigString("sh_light_"+String(i));if(!raw.length())continue;DynamicJsonDocument d(1024);if(deserializeJson(d,raw))continue;if(d["name"].is<const char*>())lightName[i]=d["name"].as<String>();if(d["on"].is<bool>())lightOn[i]=d["on"].as<bool>();}}
bool saveLightConfig(int i){
  if(i<0||i>=8)return false;
  DynamicJsonDocument d(512);d["name"]=lightName[i];d["on"]=lightOn[i];d["module"]=(i<2)?1:i;d["channel"]=(i==1)?2:1;
  String raw;if(serializeJson(d,raw)==0||!raw.length())return false;
  String key="sh_light_"+String(i);bool had=configStore.containsKey(key);String old=getConfigString(key);
  if(!configStoreCanFit(key,raw))return false;
  configStore[key]=raw;
  // Re-adding a light record must also clear an older deletion tombstone;
  // otherwise browser/device reconciliation can treat a renamed light as stale.
  if(!configStore.overflowed()&&clearConfigKeyTombstone(key))return true;
  restoreConfigStoreKey(key,had,old);return false;
}

// Names have their own small durable record. Runtime snapshots must never
// overwrite a rename after reboot or require a full runtime write to rename.
bool saveLightNames(){
  if(!fsReady)return false;
  DynamicJsonDocument d(2048);JsonArray a=d.to<JsonArray>();
  for(int i=0;i<LIGHT_COUNT;i++)a.add(lightName[i]);
  if(d.overflowed())return false;
  File f=LittleFS.open("/names.tmp","w");if(!f)return false;
  size_t expected=measureJson(d),written=serializeJson(d,f);f.flush();size_t size=f.size();f.close();
  if(written!=expected||size!=expected){LittleFS.remove("/names.tmp");return false;}
  LittleFS.remove("/names.bak");
  if(LittleFS.exists("/names.json")&&!LittleFS.rename("/names.json","/names.bak"))return false;
  if(!LittleFS.rename("/names.tmp","/names.json")){
    if(LittleFS.exists("/names.bak"))LittleFS.rename("/names.bak","/names.json");return false;
  }
  LittleFS.remove("/names.bak");return true;
}
void loadLightNames(){
  if(!fsReady)return;
  if(!LittleFS.exists("/names.json")&&LittleFS.exists("/names.bak"))LittleFS.rename("/names.bak","/names.json");
  File f=LittleFS.open("/names.json","r");if(!f)return;
  DynamicJsonDocument d(2048);auto e=deserializeJson(d,f);f.close();
  if(e||!d.is<JsonArray>()||d.size()!=LIGHT_COUNT)return;
  JsonArray a=d.as<JsonArray>();
  for(int i=0;i<LIGHT_COUNT;i++)if(!a[i].is<const char*>()||!a[i].as<String>().length())return;
  for(int i=0;i<LIGHT_COUNT;i++)lightName[i]=a[i].as<String>();
}

bool saveRuntime(){
  deltaStoreError="none";
  if(!fsReady){deltaStoreError="D305";return false;}
  // Reclaim obsolete ArduinoJson allocations before allocating a new runtime generation.
  if(!compactConfigStore()){runtimeDirty=true;return false;}
  DynamicJsonDocument d(6144);JsonArray a=d.createNestedArray("lights");for(int i=0;i<8;i++){JsonObject x=a.createNestedObject();x["on"]=lightOn[i];x["name"]=lightName[i];x["timerEnd"]=lightTimerEnd[i];}
  d["cooling"]=coolingMode;d["pump"]=pumpOn;d["coolTimerEnd"]=coolingTimerEnd;d["repeatEnabled"]=repeatEnabled;d["repeatOnSec"]=repeatOnSec;d["repeatOffSec"]=repeatOffSec;d["repeatMode"]=repeatMode;d["repeatPhase"]=repeatPhase;d["repeatPhaseEnd"]=repeatPhaseEnd;d["manualCoolingOverride"]=manualCoolingOverride;d["activeScenarioId"]=activeScenarioId;d["scenarioBaselineValid"]=scenarioBaselineValid;d["scenarioBaselineManualOverride"]=scenarioBaselineManualOverride;d["scenarioBaselinePump"]=scenarioBaselinePump;JsonArray sb=d.createNestedArray("scenarioBaselineLights");for(bool v:scenarioBaselineLights)sb.add(v);d["scenarioBaselineCooling"]=scenarioBaselineCooling;
  JsonArray sl=d.createNestedArray("scheduleLights");for(bool v:scheduleLightState)sl.add(v);JsonArray slo=d.createNestedArray("scheduleLightOverride");for(bool v:scheduleLightOverride)slo.add(v);d["scheduleCool"]=scheduleCoolState;d["scheduleCoolOverride"]=scheduleCoolOverride;
  if(d.overflowed()){deltaStoreError="D310";runtimeDirty=true;return false;}
  String raw;if(serializeJson(d,raw)==0||!raw.length()){deltaStoreError="D311";runtimeDirty=true;return false;}
  // Release the serialization pool before validating the previous generation.
  d=DynamicJsonDocument(0);
  String old=getConfigString("sys_runtime"),oldPrev=getConfigString("sys_runtime_prev");
  bool had=configStore.containsKey("sys_runtime"),hadPrev=configStore.containsKey("sys_runtime_prev");
  bool oldValid=false;
  if(had){
    // Only the shape of the lights array is needed for the backup check.
    // Filtering avoids an 8 KB allocation while processing an automation command.
    StaticJsonDocument<128> filter;filter["lights"]=true;
    DynamicJsonDocument check(4096);
    oldValid=!deserializeJson(check,old,DeserializationOption::Filter(filter))&&check.is<JsonObject>()&&check["lights"].is<JsonArray>();
  }
  // Retain one known-good runtime generation so a malformed runtime payload
  // can be recovered without discarding unrelated configuration.
  if(oldValid){
    if(!configStoreCanFit("sys_runtime_prev",old)){runtimeDirty=true;return false;}
    configStore["sys_runtime_prev"]=old;
  }
  if(!configStoreCanFit("sys_runtime",raw)){
    restoreConfigStoreKey("sys_runtime_prev",hadPrev,oldPrev);
    runtimeDirty=true;return false;
  }
  configStore["sys_runtime"]=raw;
  if(!configStore.overflowed()&&saveConfigStore()){runtimeDirty=false;return true;}
  restoreConfigStoreKey("sys_runtime",had,old);
  restoreConfigStoreKey("sys_runtime_prev",hadPrev,oldPrev);
  runtimeDirty=true;return false;
}
void loadRuntime(){
  String raw=getConfigString("sys_runtime");DynamicJsonDocument d(8192);bool recovered=false;
  bool valid=raw.length()&&!deserializeJson(d,raw)&&d.is<JsonObject>()&&d["lights"].is<JsonArray>();
  if(!valid){
    d.clear();String backup=getConfigString("sys_runtime_prev");
    valid=backup.length()&&!deserializeJson(d,backup)&&d.is<JsonObject>()&&d["lights"].is<JsonArray>();
    if(valid)recovered=true;
  }
  if(!valid){
    // Neither generation is usable. Discard the broken backup so the next
    // successful runtime save can establish a fresh known-good generation.
    configStore.remove("sys_runtime_prev");compactConfigStore();
    runtimeDirty=true;return;
  }
  JsonArray a=d["lights"].as<JsonArray>();for(int i=0;i<8&&i<(int)a.size();i++){if(a[i]["on"].is<bool>())lightOn[i]=a[i]["on"].as<bool>();if(a[i]["name"].is<const char*>())lightName[i]=a[i]["name"].as<String>();lightTimerEnd[i]=a[i]["timerEnd"]|0ULL;}
  coolingMode=d["cooling"]|"off";if(coolingMode!="off"&&coolingMode!="slow"&&coolingMode!="fast")coolingMode="off";pumpOn=d["pump"]|false;coolingTimerEnd=d["coolTimerEnd"]|0ULL;
  repeatEnabled=d["repeatEnabled"]|false;repeatOnSec=d["repeatOnSec"]|0U;repeatOffSec=d["repeatOffSec"]|0U;repeatMode=d["repeatMode"]|"slow";repeatPhase=d["repeatPhase"]|"on";repeatPhaseEnd=d["repeatPhaseEnd"]|0ULL;manualCoolingOverride=d["manualCoolingOverride"]|false;activeScenarioId=d["activeScenarioId"]|"";scenarioBaselineValid=d["scenarioBaselineValid"]|false;scenarioBaselineManualOverride=d["scenarioBaselineManualOverride"]|false;scenarioBaselinePump=d["scenarioBaselinePump"]|false;scenarioBaselineCooling=d["scenarioBaselineCooling"]|"off";JsonArray sb=d["scenarioBaselineLights"].as<JsonArray>();for(int i=0;i<8&&i<(int)sb.size();i++)scenarioBaselineLights[i]=sb[i]|false;
  if(repeatMode!="slow"&&repeatMode!="fast")repeatMode="slow";if(repeatPhase!="on"&&repeatPhase!="off")repeatPhase="on";
  if(!repeatOnSec||!repeatOffSec||repeatOnSec>86400||repeatOffSec>86400||!repeatPhaseEnd)repeatEnabled=false;
  if(scenarioBaselineCooling!="off"&&scenarioBaselineCooling!="slow"&&scenarioBaselineCooling!="fast")scenarioBaselineCooling="off";
  if(!activeScenarioId.length())scenarioBaselineValid=false;
  if(coolingMode!="off")pumpOn=true;
  JsonArray sl=d["scheduleLights"].as<JsonArray>();for(int i=0;i<8&&i<(int)sl.size();i++)scheduleLightState[i]=sl[i]|false;JsonArray slo=d["scheduleLightOverride"].as<JsonArray>();for(int i=0;i<8&&i<(int)slo.size();i++)scheduleLightOverride[i]=slo[i]|false;scheduleCoolState=d["scheduleCool"]|false;scheduleCoolOverride=d["scheduleCoolOverride"]|false;if(coolingTimerEnd&&repeatEnabled){repeatEnabled=false;repeatPhaseEnd=0;}if(scheduleCoolState&&!scheduleCoolOverride){coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;}runtimeDirty=recovered;
}

