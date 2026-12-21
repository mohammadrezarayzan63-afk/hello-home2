#pragma once
// Durable configuration and runtime persistence module

String getConfigString(const String& key);
bool configStoreCanFit(const String& key,const String& value){
  if(configStore.overflowed())return false;
  bool had=configStore.containsKey(key);String previous="";
  if(had){const char* p=configStore[key];if(p)previous=String(p);}
  // Remove the old value before allocating its replacement. ArduinoJson 6
  // does not reclaim the old string allocation on assignment alone.
  configStore.remove(key.c_str());configStore.garbageCollect();
  const size_t used=configStore.memoryUsage(),capacity=configStore.capacity();
  const size_t reserve=value.length()+1+key.length()+40;
  if(used<=capacity&&capacity-used>=reserve)return true;
  if(had)configStore[key]=previous;
  configStore.garbageCollect();return false;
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
    if(hadList){configStore.remove("sh_deleted_keys");configStore.garbageCollect();}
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
  configStore.garbageCollect();
  if(!configStore.overflowed()&&saveConfigStore())return true;
  restoreConfigDocumentSnapshot(backup);
  return false;
}
bool removeConfigKeyWithTombstone(const String& key){return removeConfigKeysWithTombstones(&key,1);}
bool clearConfigKeyTombstone(const String& key){return updateDeletedConfigKey(key,false);}
void restoreConfigStoreKey(const String& key,bool had,const String& value){
  configStore.remove(key.c_str());configStore.garbageCollect();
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
  if(!fsReady) return false;
  // Compact before checking capacity: repeated key replacement/removal in
  // ArduinoJson 6 otherwise leaves unreachable allocations in the pool.
  if(!configStore.overflowed()) configStore.garbageCollect();
  if(configStore.overflowed()) return false;
  File f=LittleFS.open("/config.tmp","w"); if(!f)return false;
  size_t expected=measureJson(configStore); size_t n=serializeJson(configStore,f); f.flush(); size_t actual=f.size(); f.close(); if(!n||n!=expected||actual!=expected)return false;
  LittleFS.remove("/config.bak");
  if(LittleFS.exists("/config.json")&&!LittleFS.rename("/config.json","/config.bak"))return false;
  if(!LittleFS.rename("/config.tmp","/config.json")){
    if(LittleFS.exists("/config.bak"))LittleFS.rename("/config.bak","/config.json");
    return false;
  }
  LittleFS.remove("/config.bak");
  // ArduinoJson 6 uses a monotonic pool: remove()/replacement do not reclaim
  // old allocations. Compact after each durable write to prevent gradual pool exhaustion.
  configStore.garbageCollect();
  return true;
}
void loadConfigStore(){
  configStore.clear(); if(!fsReady)return;
  if(!LittleFS.exists("/config.json")&&LittleFS.exists("/config.bak"))LittleFS.rename("/config.bak","/config.json");
  if(!LittleFS.exists("/config.json"))return;
  File f=LittleFS.open("/config.json","r"); if(!f)return;
  auto e=deserializeJson(configStore,f); f.close();
  if(e||!configStore.is<JsonObject>()){
    configStore.clear();
    if(LittleFS.exists("/config.bak")){
      File b=LittleFS.open("/config.bak","r");
      if(b){auto be=deserializeJson(configStore,b);b.close();
        if(be||!configStore.is<JsonObject>())configStore.clear();
        else{LittleFS.remove("/config.json");LittleFS.rename("/config.bak","/config.json");}
      }
    }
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

bool saveRuntime(){
  if(!fsReady)return false;
  DynamicJsonDocument d(6144);JsonArray a=d.createNestedArray("lights");for(int i=0;i<8;i++){JsonObject x=a.createNestedObject();x["on"]=lightOn[i];x["name"]=lightName[i];x["timerEnd"]=lightTimerEnd[i];}
  d["cooling"]=coolingMode;d["pump"]=pumpOn;d["coolTimerEnd"]=coolingTimerEnd;d["repeatEnabled"]=repeatEnabled;d["repeatOnSec"]=repeatOnSec;d["repeatOffSec"]=repeatOffSec;d["repeatMode"]=repeatMode;d["repeatPhase"]=repeatPhase;d["repeatPhaseEnd"]=repeatPhaseEnd;d["manualCoolingOverride"]=manualCoolingOverride;d["activeScenarioId"]=activeScenarioId;d["scenarioBaselineValid"]=scenarioBaselineValid;d["scenarioBaselineManualOverride"]=scenarioBaselineManualOverride;d["scenarioBaselinePump"]=scenarioBaselinePump;JsonArray sb=d.createNestedArray("scenarioBaselineLights");for(bool v:scenarioBaselineLights)sb.add(v);d["scenarioBaselineCooling"]=scenarioBaselineCooling;
  JsonArray sl=d.createNestedArray("scheduleLights");for(bool v:scheduleLightState)sl.add(v);JsonArray slo=d.createNestedArray("scheduleLightOverride");for(bool v:scheduleLightOverride)slo.add(v);d["scheduleCool"]=scheduleCoolState;d["scheduleCoolOverride"]=scheduleCoolOverride;
  if(d.overflowed()){runtimeDirty=true;return false;}
  String raw;if(serializeJson(d,raw)==0||!raw.length()){runtimeDirty=true;return false;}
  String old=getConfigString("sys_runtime"),oldPrev=getConfigString("sys_runtime_prev");
  bool had=configStore.containsKey("sys_runtime"),hadPrev=configStore.containsKey("sys_runtime_prev");
  bool oldValid=false;
  if(had){DynamicJsonDocument check(8192);oldValid=!deserializeJson(check,old)&&check.is<JsonObject>()&&check["lights"].is<JsonArray>();}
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
    configStore.remove("sys_runtime_prev");configStore.garbageCollect();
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

