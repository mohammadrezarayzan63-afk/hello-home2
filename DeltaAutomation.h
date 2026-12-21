#pragma once
// Timers, weekly schedules, temperature automation and scenario engine
String jsonIdString(JsonVariantConst v){
  if(v.is<const char*>())return String(v.as<const char*>());
  char buffer[24];
  if(v.is<uint64_t>()){snprintf(buffer,sizeof(buffer),"%llu",(unsigned long long)v.as<uint64_t>());return String(buffer);}
  if(v.is<int64_t>()){snprintf(buffer,sizeof(buffer),"%lld",(long long)v.as<int64_t>());return String(buffer);}
  return "";
}
void loadAutoConfig(){
  autoEnabled=false;autoStart=28;autoStop=24;autoMode="slow";autoActiveId="";
  DynamicJsonDocument d(4096);String s=getConfigString("sh_auto_cooling");
  if(s.length()&&!deserializeJson(d,s)){
    autoEnabled=d["enabled"]|false;autoStart=d["start"]|28.0f;autoStop=d["stop"]|24.0f;
    autoMode=d["mode"]|"slow";autoActiveId=jsonIdString(d["activeId"]);
  }
  // If a named rule is selected, its values must exist in the saved rule list.
  if(autoActiveId.length()){
    bool found=false;DynamicJsonDocument rules(24000);String rr=getConfigString("sh_auto_rules");
    if(rr.length()&&!deserializeJson(rules,rr)&&rules.is<JsonArray>()){
      for(JsonObjectConst r:rules.as<JsonArrayConst>()){
        if(jsonIdString(r["id"])==autoActiveId){autoStart=r["start"]|autoStart;autoStop=r["stop"]|autoStop;autoMode=r["mode"]|autoMode;found=true;break;}
      }
    }
    if(!found)autoEnabled=false;
  }
  if(autoStart<10||autoStart>50||autoStop<5||autoStop>49||autoStart<=autoStop||(autoMode!="slow"&&autoMode!="fast")){
    autoEnabled=false;autoStart=28;autoStop=24;autoMode="slow";
  }
}
uint8_t weekDayIndex(const tm& t){return (t.tm_wday+1)%7;} // Gregorian tm_wday is only used to identify weekday; UI index: Saturday=0 ... Friday=6
int parseMinute(const char* p){
  if(!p||strlen(p)!=5||p[2]!=':'||p[0]<'0'||p[0]>'9'||p[1]<'0'||p[1]>'9'||p[3]<'0'||p[3]>'9'||p[4]<'0'||p[4]>'9')return -1;
  int h=(p[0]-'0')*10+(p[1]-'0'),m=(p[3]-'0')*10+(p[4]-'0');
  if(h>23||m>59)return -1;
  return h*60+m;
}
bool scheduleActive(JsonObjectConst s,const tm& t,const char* from,const char* to){
  int a=parseMinute(s[from] | ""),b=parseMinute(s[to] | "");
  JsonArrayConst days=s["days"].as<JsonArrayConst>();
  if(a<0||b<0||a==b||days.isNull()||!days.size())return false;
  int now=t.tm_hour*60+t.tm_min,today=weekDayIndex(t),yesterday=(today+6)%7;
  bool hasToday=false,hasYesterday=false;
  for(JsonVariantConst v:days){if(!v.is<int>())continue;int x=v.as<int>();if(x<0||x>6)continue;if(x==today)hasToday=true;if(x==yesterday)hasYesterday=true;}
  if(a<b)return hasToday&&now>=a&&now<b;
  return (hasToday&&now>=a)||(hasYesterday&&now<b);
}
bool scheduleStatusRaw(const String& raw,const tm& t,bool cool,bool& hasEntries){
  hasEntries=false;if(!raw.length())return false;
  DynamicJsonDocument d(20000);
  if(deserializeJson(d,raw)||!d.is<JsonArray>())return false;
  JsonArrayConst entries=d.as<JsonArrayConst>();
  hasEntries=entries.size()>0;
  for(JsonObjectConst x:entries){
    if(cool){if(scheduleActive(x,t,"start","end"))return true;}
    else if(scheduleActive(x,t,"on","off"))return true;
  }
  return false;
}
bool anyScheduleRaw(const String& raw,const tm& t,bool cool){bool hasEntries=false;return scheduleStatusRaw(raw,t,cool,hasEntries);}
bool anySchedule(const String& key,int lamp,const tm& t,bool cool){(void)lamp;return anyScheduleRaw(getConfigString(key),t,cool);}
bool scheduleNowForKey(const String& key,bool cool){uint64_t epoch=nowEpoch();if(!epoch)return false;time_t localEpoch=(time_t)epoch+(time_t)timezoneOffsetMinutes*60;tm t{};if(!gmtime_r(&localEpoch,&t))return false;return anySchedule(key,-1,t,cool);}
bool isCoolingScheduleActiveNow(){return scheduleNowForKey("sh_cool_schedules",true);}
void evaluateSchedules(){
  // Scenarios own outputs until disabled. Manual overrides take precedence over
  // weekly schedules only for the currently active interval.
  if(scenarioBaselineValid)return;
  uint64_t epoch=nowEpoch();if(!epoch)return;
  time_t localEpoch=(time_t)epoch+(time_t)timezoneOffsetMinutes*60;tm t{};if(!gmtime_r(&localEpoch,&t))return;
  bool changed=false,moduleChanged[RF_MODULE_COUNT]={false,false,false,false,false};
  for(int i=0;i<LIGHT_COUNT;i++){
    String scheduleKey="sh_light_schedules_"+String(i);bool has=false;
    bool active=scheduleStatusRaw(getConfigString(scheduleKey),t,false,has);
    if(!has){
      // Removing a schedule must not undo a manual change made while that
      // schedule was active. Clear stale ownership so a future schedule can run.
      bool wasScheduled=scheduleLightState[i];
      bool preserveManual=scheduleLightOverride[i];
      if(wasScheduled||scheduleLightOverride[i]){
        scheduleLightState[i]=false;
        scheduleLightOverride[i]=false;
        if(wasScheduled&&!preserveManual){
          if(lightOn[i]){lightOn[i]=false;moduleChanged[rfModuleForLight(i)]=true;}
          lightTimerEnd[i]=0;
          saveLightConfig(i);
        }
        changed=true;
      }
      continue;
    }
    bool wasActive=scheduleLightState[i];
    bool wasManualOverride=scheduleLightOverride[i];
    bool lightChanged=false;
    if(!active&&wasManualOverride){
      // A manual command made during the schedule window owns the resulting
      // state. Release schedule ownership at the interval end without undoing
      // that manual ON/OFF state or its timer.
      scheduleLightOverride[i]=false;
      scheduleLightState[i]=false;
      lightChanged=true;
    }else{
      scheduleLightState[i]=active;
      if(active&&!scheduleLightOverride[i]){
        if(!lightOn[i]){lightOn[i]=true;moduleChanged[rfModuleForLight(i)]=true;lightChanged=true;}
        if(lightTimerEnd[i]){lightTimerEnd[i]=0;lightChanged=true;}
      }else if(!active&&wasActive){
        if(lightOn[i]){lightOn[i]=false;moduleChanged[rfModuleForLight(i)]=true;}
        lightTimerEnd[i]=0;lightChanged=true;
      }
      if(wasActive!=active)lightChanged=true;
    }
    if(lightChanged){changed=true;saveLightConfig(i);}
  }
  for(int m=0;m<RF_MODULE_COUNT;m++)if(moduleChanged[m]){if(m==0)sendRfModule(0,lightOn[0],lightOn[1]);else sendRfModule(m,lightOn[m+1],false);}
  bool hasCool=false;
  bool activeCool=scheduleStatusRaw(getConfigString("sh_cool_schedules"),t,true,hasCool);
  // Deleting the schedule during a manual override preserves that manual
  // selection. A normal schedule end also preserves an in-window manual
  // selection, but releases its lock so temperature automation can resume.
  bool preserveDeletedCoolOverride=!hasCool&&scheduleCoolState&&scheduleCoolOverride;
  if(activeCool){
    if(!scheduleCoolState){
      // A newly-entered weekly interval takes ownership from old manual/timer
      // state. This prevents a stale override from blocking the schedule.
      scheduleCoolState=true;
      scheduleCoolOverride=false;
      manualCoolingOverride=false;
      if(coolingTimerEnd||repeatEnabled){coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;changed=true;}
      changed=true;
    }
    if(!scheduleCoolOverride){
      if(coolingTimerEnd||repeatEnabled){coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;changed=true;}
      if(coolingMode!="slow"){setCooling("slow",false);changed=true;}
    }
  }else if(scheduleCoolState){
    bool hadManualScheduleOverride=scheduleCoolOverride;
    scheduleCoolState=false;
    scheduleCoolOverride=false;
    if(!preserveDeletedCoolOverride){
      coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;
      // Do not erase a manual mode selected during the schedule interval.
      if(!hadManualScheduleOverride)setCooling("off",false);
      // A manual mode selected during this weekly interval remains the owner
      // after the interval ends. Keep temperature automation locked out until
      // the user explicitly changes/cancels that manual choice.
      manualCoolingOverride=hadManualScheduleOverride;
    }
    changed=true;
  }
  if(changed)saveRuntime();
}
void evaluateAuto(){
  if(!autoEnabled||!isfinite(ambientTemp)||scenarioBaselineValid||scheduleCoolState||manualCoolingOverride||repeatEnabled||coolingTimerEnd)return;
  if(ambientTemp>=autoStart&&coolingMode=="off")setCooling(autoMode);
  else if(ambientTemp<=autoStop&&coolingMode!="off")setCooling("off");
}
void serviceTimers(){
  uint64_t now=nowEpoch();if(!now)return;
  const bool scenarioOwns=scenarioBaselineValid;
  bool changed=false,moduleChanged[RF_MODULE_COUNT]={false,false,false,false,false};
  for(int i=0;i<LIGHT_COUNT;i++){
    if(!scheduleLightState[i]&&!scheduleLightOverride[i]&&lightTimerEnd[i]&&now>=lightTimerEnd[i]){
      lightTimerEnd[i]=0;
      if(scenarioOwns){
        // The scenario keeps the physical output until it is released, but an
        // elapsed countdown must update the saved pre-scenario state.
        scenarioBaselineLights[i]=false;
      }else{
        lightOn[i]=false;moduleChanged[rfModuleForLight(i)]=true;
      }
      changed=true;
    }
  }
  for(int m=0;m<RF_MODULE_COUNT;m++)if(moduleChanged[m]){
    if(m==0)sendRfModule(0,lightOn[0],lightOn[1]);else sendRfModule(m,lightOn[m+1],false);
  }
  if(coolingTimerEnd&&now>=coolingTimerEnd){
    coolingTimerEnd=0;
    if(scenarioOwns){scenarioBaselineCooling="off";scenarioBaselinePump=false;scenarioBaselineManualOverride=true;}
    else{manualCoolingOverride=true;setCooling("off",false);}
    changed=true;
  }
  if(repeatEnabled&&repeatPhaseEnd&&now>=repeatPhaseEnd&&repeatOnSec&&repeatOffSec){
    uint64_t firstEnd=repeatPhaseEnd,delta=now-firstEnd;
    String phase=(repeatPhase=="on")?"off":"on";
    uint32_t firstDuration=(phase=="on")?repeatOnSec:repeatOffSec;
    if(delta<firstDuration){repeatPhase=phase;repeatPhaseEnd=firstEnd+firstDuration;}
    else{
      delta-=firstDuration;
      String base=(phase=="off")?"on":"off";
      uint32_t baseDuration=(base=="on")?repeatOnSec:repeatOffSec;
      uint64_t cycle=(uint64_t)repeatOnSec+(uint64_t)repeatOffSec;
      uint64_t pos=cycle?(delta%cycle):0;
      if(pos<baseDuration){repeatPhase=base;repeatPhaseEnd=now+(baseDuration-pos);}
      else{repeatPhase=(base=="on")?"off":"on";repeatPhaseEnd=now+(cycle-pos);}
    }
    if(scenarioOwns){
      scenarioBaselineCooling=(repeatPhase=="on")?repeatMode:"off";
      scenarioBaselinePump=(scenarioBaselineCooling!="off");
      scenarioBaselineManualOverride=true;
    }else setCooling(repeatPhase=="on"?repeatMode:"off",false);
    changed=true;
  }
  if(changed&&!saveRuntime())runtimeDirty=true;
}
void readTemperature(){
  uint32_t now=millis();if(now-lastTempRead<1000)return;lastTempRead=now;
  uint32_t mv=0;for(int i=0;i<8;i++)mv+=analogReadMilliVolts(LM35_PIN);
  float average=mv/8.0f;float t=average/10.0f;
  if(!(average>=5.0f&&average<=1500.0f&&t>=0.0f&&t<=150.0f)){
    ambientTemp=NAN;if(!tempInvalidSince)tempInvalidSince=now;
    // Fail safe: if the sensor is missing while the cooler is being driven only by
    // temperature automation, stop the cooler after a short fault confirmation.
    if(now-tempInvalidSince>=5000&&autoEnabled&&!scenarioBaselineValid&&!scheduleCoolState&&!manualCoolingOverride&&!repeatEnabled&&!coolingTimerEnd&&coolingMode!="off"){
      // A sensor fault must never leave an automatically-driven cooler running
      // merely because LittleFS cannot persist the shutdown. Cut the relays first,
      // then retry persistence in the background. Scenarios retain ownership.
      setCooling("off",false);
      if(!saveRuntime())runtimeDirty=true;
    }
    return;
  }
  tempInvalidSince=0;ambientTemp=t;evaluateAuto();
}

void applyAllOutputs(){sendAllLightModules();setCooling(coolingMode,false);setPump(pumpOn,false);}
