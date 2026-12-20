#pragma once
// GPIO, relays, PT2262 interface and physical input module
static inline uint8_t relayLevel(bool on){return (on==RELAY_ACTIVE_HIGH)?HIGH:LOW;}
void writeRelay(uint8_t pin,bool on){digitalWrite(pin,relayLevel(on));}
uint64_t nowEpoch(){
  if(!timeValid) return 0;
  time_t now=time(nullptr);
  return (now>=1700000000 && now<=4102444800LL)?(uint64_t)now:0;
}

void setTri(uint8_t pin,bool low){ if(low){pinMode(pin,OUTPUT);digitalWrite(pin,LOW);}else{digitalWrite(pin,LOW);pinMode(pin,INPUT);} }
// PT2273 receiver addresses: A0/A1/A2 (PT2273 pins 1/2/3).
// Module 1=FFF, 2=LFF, 3=FLF, 4=LLF, 5=FFL. FLOAT is INPUT, not HIGH.
static const bool RF_ADDRESS_LOW[RF_MODULE_COUNT][3]={{false,false,false},{true,false,false},{false,true,false},{true,true,false},{false,false,true}};
// Non-blocking PT2262 transmitter. Keep the known-tested 1000 ms TE-low
// interval: shorter 250 ms pulses caused intermittent receiver acquisition.
// millis() keeps HTTP, timers and temperature service responsive.
static bool rfPending[RF_MODULE_COUNT]={false,false,false,false,false};
static bool rfPendingPriority[RF_MODULE_COUNT]={false,false,false,false,false};
static uint32_t rfPendingOrder[RF_MODULE_COUNT]={0,0,0,0,0};
static uint32_t rfOrderCounter=0;
static bool rfPendingCh0[RF_MODULE_COUNT]={false,false,false,false,false};
static bool rfPendingCh1[RF_MODULE_COUNT]={false,false,false,false,false};
static int8_t rfActiveModule=-1;
static uint8_t rfPhase=0; // 0 idle, 1 TE pulse, 2 post-pulse guard
static uint32_t rfPhaseAt=0;
void sendRfModule(uint8_t module,bool ch0,bool ch1,bool priority=false){
  if(module>=RF_MODULE_COUNT)return;
  // A queued user command must not be overwritten by a later timer/calendar
  // update. A newer user command may replace an older queued state.
  if(rfPending[module]&&rfPendingPriority[module]&&!priority)return;
  if(!rfPending[module]||(priority&&!rfPendingPriority[module]))rfPendingOrder[module]=++rfOrderCounter;
  rfPendingCh0[module]=ch0;rfPendingCh1[module]=ch1;rfPending[module]=true;
  if(priority)rfPendingPriority[module]=true;
}
void serviceRf(){
  uint32_t now=millis();
  if(rfPhase==3){
    if((uint32_t)(now-rfPhaseAt)>=3){digitalWrite(PT_TE_PIN,LOW);rfPhase=1;rfPhaseAt=now;}
    return;
  }
  if(rfPhase==1){
    // PT2262 must remain enabled for the full, previously tested 1000 ms.
    // Do not shorten this: brief windows can miss receiver code acquisition.
    if((uint32_t)(now-rfPhaseAt)>=1000){
      digitalWrite(PT_TE_PIN,HIGH);
      rfPhase=2;
      rfPhaseAt=now;
    }
    return;
  }
  if(rfPhase==2){
    if((uint32_t)(now-rfPhaseAt)<40)return;
    rfPhase=0;rfActiveModule=-1;
  }
  if(rfPhase==0){
    int selected=-1;
    for(uint8_t m=0;m<RF_MODULE_COUNT;m++)if(rfPending[m]){
      if(selected<0||rfPendingPriority[m]>rfPendingPriority[selected]||
         (rfPendingPriority[m]==rfPendingPriority[selected]&&rfPendingOrder[m]<rfPendingOrder[selected]))selected=m;
    }
    if(selected>=0){uint8_t m=(uint8_t)selected;bool a=rfPendingCh0[m],b=rfPendingCh1[m];
      rfPending[m]=false;rfPendingPriority[m]=false;rfPendingOrder[m]=0;rfActiveModule=(int8_t)m;
      digitalWrite(PT_TE_PIN,HIGH);
      setTri(PT_A0_PIN,RF_ADDRESS_LOW[m][0]);setTri(PT_A1_PIN,RF_ADDRESS_LOW[m][1]);setTri(PT_A2_PIN,RF_ADDRESS_LOW[m][2]);
      digitalWrite(PT_D0_PIN,a?HIGH:LOW);digitalWrite(PT_D1_PIN,b?HIGH:LOW);
      rfPhase=3;rfPhaseAt=now;
    }
  }
}
uint8_t rfModuleForLight(int i){return (i<2)?0:(uint8_t)(i-1);}
uint8_t rfChannelForLight(int i){return (i==1)?1:0;}
void sendAllLightModules(bool priority=false){
  sendRfModule(0,lightOn[0],lightOn[1],priority);
  for(uint8_t m=1;m<RF_MODULE_COUNT;m++)sendRfModule(m,lightOn[m+1],false,priority);
}
void sendLight(int i,bool on,bool priority=false){
  if(i<0||i>=LIGHT_COUNT)return;
  uint8_t m=rfModuleForLight(i);
  bool a=(i==0||i==1)?lightOn[0]:lightOn[i];
  bool b=(i==0||i==1)?lightOn[1]:false;
  if(rfChannelForLight(i)==0)a=on;else b=on;
  sendRfModule(m,a,b,priority);
}
bool saveRuntime();
bool applyLight(int i,bool on,bool persist=true,bool priority=false){
  if(i<0||i>=LIGHT_COUNT)return false;
  bool old=lightOn[i]; uint64_t oldTimer=lightTimerEnd[i];
  // Apply the physical command first. Flash/config writes must never cancel a
  // user's manual command or roll the output back after it has been requested.
  lightOn[i]=on; lightTimerEnd[i]=0;
  if(i==0)digitalWrite(TEST_LED_PIN,on?HIGH:LOW);
  sendLight(i,on,priority);
  if(!saveLightConfig(i))runtimeDirty=true;
  if(persist&&!saveRuntime())runtimeDirty=true;
  return true;
}
static uint32_t coolingStartAt=0;
static String coolingStartMode="off";
inline void syncLight1BoardLed(){
  // Board LED on GPIO2 mirrors light index 0: "لوستر پذیرایی ۱".
  // It is deliberately independent of cooler mode and relay transitions.
  pinMode(TEST_LED_PIN,OUTPUT);
  digitalWrite(TEST_LED_PIN,lightOn[0]?HIGH:LOW);
}
void serviceCoolingTransition(){
  if(!coolingStartAt)return;
  if((int32_t)(millis()-coolingStartAt)<0)return;
  coolingStartAt=0;
  if(coolingMode!=coolingStartMode||coolingMode=="off")return;
  // Pump has already been energized for at least 350 ms.
  if(coolingMode=="slow"){
    writeRelay(COOL_LOW_PIN,true);digitalWrite(LED_LOW_PIN,HIGH);
  }else if(coolingMode=="fast"){
    writeRelay(COOL_HIGH_PIN,true);digitalWrite(LED_HIGH_PIN,HIGH);
  }
}
bool setCooling(String mode,bool persist=true){
  if(mode!="off"&&mode!="slow"&&mode!="fast")return false;
  const String oldMode=coolingMode;const bool oldPump=pumpOn;
  const bool nextPump=(mode!="off")?true:((oldMode!="off")?false:oldPump);
  // Change relay outputs before attempting flash persistence. A storage error
  // must not prevent a manual cooler command from reaching the hardware.
  coolingMode=mode;pumpOn=nextPump;
  // Break-before-make: both single-NO speed relays are released first.
  writeRelay(COOL_LOW_PIN,false);writeRelay(COOL_HIGH_PIN,false);
  digitalWrite(LED_LOW_PIN,LOW);digitalWrite(LED_HIGH_PIN,LOW);
  coolingStartAt=0;coolingStartMode="off";
  if(mode!="off"){
    writeRelay(PUMP_PIN,true);
    coolingStartMode=mode;coolingStartAt=millis()+350;
  }else{
    writeRelay(PUMP_PIN,nextPump);
  }
  if(persist&&!saveRuntime())runtimeDirty=true;
  return true;
}
bool setPump(bool on,bool persist=true){
  // Never permit the pump to be switched off while the cooler fan is running.
  if(!on&&coolingMode!="off")return false;
  bool old=pumpOn;
  pumpOn=on;
  if(persist&&!saveRuntime()){pumpOn=old;return false;}
  writeRelay(PUMP_PIN,on);
  return true;
}

bool isCoolingScheduleActiveNow();
bool releaseScenarioForManualCommand();
extern bool scenarioReleasePending;
void rollbackPendingScenarioRelease();
void commitPendingScenarioRelease();
void serviceKeys(){
  const uint8_t pins[3]={KEY_OFF_PIN,KEY_LOW_PIN,KEY_HIGH_PIN};uint32_t now=millis();
  for(int i=0;i<3;i++){
    bool r=digitalRead(pins[i]);if(r!=keyRaw[i]){keyRaw[i]=r;keyChanged[i]=now;}
    if(now-keyChanged[i]>35&&r!=keyStable[i]){
      keyStable[i]=r;if(r!=LOW)continue;
      if(scenarioBaselineValid && !releaseScenarioForManualCommand()){
        // A failed flash write must not swallow a physical OFF or speed key.
        scenarioBaselineValid=false;activeScenarioId="";runtimeDirty=true;
      }
      // Physical user input has the same priority as a phone/voice command.
      // Remove every competing cooler automation before applying the key.
      String keys[2]={"sh_cool_schedules","sh_auto_cooling"};
      // Physical keys remain usable even if LittleFS did not mount. In that
      // case there is no loaded schedule document to clear; apply the hardware
      // command immediately and mark persistence as unavailable.
      if(fsReady){
        if(!removeConfigKeysWithTombstones(keys,2)){
          configStore.remove(keys[0].c_str());configStore.remove(keys[1].c_str());
          configStore.garbageCollect();runtimeDirty=true;
        }
      }else{
        autoEnabled=false;autoActiveId="";scheduleCoolState=false;scheduleCoolOverride=false;runtimeDirty=true;
      }
      commitPendingScenarioRelease();
      autoEnabled=false;autoActiveId="";scheduleCoolState=false;scheduleCoolOverride=false;
      coolingTimerEnd=0;repeatEnabled=false;repeatPhaseEnd=0;manualCoolingOverride=true;
      String requested=(i==0)?"off":(i==1)?"slow":"fast";
      bool applied=setCooling(requested,true);
      // Physical input is immediate even if flash is temporarily unavailable;
      // retain runtimeDirty so persistence is retried without losing the command.
      if(!applied){applied=setCooling(requested,false);if(applied)runtimeDirty=true;}
    }
  }
}
