/*
 DELTA SMART HOME v276 - HTTPS APP AND LOCAL-FIRST ROUTING
 Autonomous firmware: phone is configuration + monitoring only.
 Required libraries: ArduinoJson 6.x, Pinscope 0.2.15, SuperDMZ 1.2.x (legacy fallback only), ESP32 Arduino core.

 PIN MAP (ESP32-WROOM 30-pin):
 PT2262 A0 pin1 -> GPIO32; A1 pin2 -> GPIO33; A2 pin3 -> GPIO21 (LOW/FLOAT addressing)
 GPIO25 -> PT2262 D0 pin13; GPIO27 -> PT2262 D1 pin12
 GPIO26 -> PT2262 /TE pin14; PT2262 DOUT pin17 -> RF transmitter DATA
 No extra logic IC or hardware component is added; the address/data/control signals are direct.
 PT2262 pin9 GND, pin18 +5V; pins15-16 oscillator resistor (retain tested value)
 PT2262 address pins 4..8 FLOAT; pins10-11 GND; A0/A1/A2 select five modules
 Direct GPIO-to-PT2262 connections only; no buffer or level-shifter is fitted.
 LM35 OUT -> GPIO34 (power classic LM35 from +5V; output is 10mV/°C and stays below 3V3 in its rated range)
 Cooler LOW relay -> GPIO13; HIGH relay -> GPIO14 (interlocked)
 Separate LOW LED -> GPIO18 through resistor; HIGH LED -> GPIO19 through resistor
 Cooler keys (momentary to GND, INPUT_PULLUP): OFF GPIO4, LOW GPIO17, HIGH GPIO23
 Pump relay -> GPIO16 (forced ON with either cooler speed)
 TIME: NTP over saved home Wi-Fi; phone is fallback; no RTC module is used.
 GPIO2 onboard LED mirrors light index 0 (لوستر پذیرایی ۱); cooler mode does not control this LED.

 IMPORTANT: ESP32 GPIOs are 3.3V-only. Do not feed 5V signals into them.
 Use the existing relay hardware only; confirm its polarity before any mains wiring.
 A0/A1/A2 use only LOW or INPUT/FLOAT, so no 5V logic is applied to ESP32 pins.
 Test each PT2272-L4 address and output with low-voltage indicators before mains.
*/
#include <WiFi.h>
#include <WebServer.h>
#include <ESPmDNS.h>
// Optional external tunnel libraries. Local control works without them.
#if __has_include(<pinscope.h>)
#include <pinscope.h>
#define DELTA_HAS_PINSCOPE 1
#else
#define DELTA_HAS_PINSCOPE 0
enum { PINSCOPE_STOPPED=0, PINSCOPE_CONNECTING=1, PINSCOPE_ONLINE=2, PINSCOPE_REJECTED=3 };
struct pinscope_config_t { const char* project_key; const char* firmware_version; };
inline int pinscope_start(pinscope_config_t*) { return -1; }
inline int pinscope_state() { return PINSCOPE_STOPPED; }
inline const char* pinscope_url() { return ""; }
#endif
#if __has_include(<SuperDMZ.h>)
#include <SuperDMZ.h>
#else
// Local-only fallback: never reports an external connection.
class SuperDMZ {
public:
  bool begin(const char*, unsigned short) { return false; }
  bool isOnline() { return false; }
  const char* publicUrl() { return ""; }
  void loop() {}
};
#endif
#include <LittleFS.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <time.h>
#include <esp_sntp.h>
#include <esp_wifi.h>
#include <sys/time.h>
#include <math.h>
#include <string.h>
#include <stdio.h>
#include <atomic>

static const char* AP_SSID = "SmartHome-Test";
// Default customer-facing HTTPS app URL. Keep in sync with DeltaHttp.h CORS allowlist.
static const char* DEFAULT_APP_URL = "https://delta-smart-home-1.vercel.app";
// Private project credential: firmware-only; do not copy into web assets or public reports.
static const char* PINSCOPE_PROJECT_KEY = "psk_Aihc8u8T9NVfGLlYGD9enCaI";
static const char AP_PASSWORD[] = "DeltaHome155"; // Wi-Fi password for the ESP32 setup access point.
static const char API_DEFAULT_PASSWORD[] = "Mohammad63"; // Customer login password; separate from the AP Wi-Fi password.
static_assert(sizeof(AP_PASSWORD)-1 >= 8, "AP_PASSWORD must be at least 8 characters; open AP is not allowed");
static const char* API_USER = "delta";
static const char* API_PASSWORD = AP_PASSWORD;
static constexpr bool RELAY_ACTIVE_HIGH = true;
// Canonical production RF pin map; keep synchronized with PIN_MAP.txt and DeltaHardware.h.
static constexpr uint8_t PT_A0_PIN=32, PT_A1_PIN=33, PT_A2_PIN=21;
static constexpr uint8_t PT_D0_PIN=25, PT_D1_PIN=27, PT_TE_PIN=26;
static constexpr uint8_t LIGHT_COUNT=6, RF_MODULE_COUNT=5;
static constexpr uint8_t LM35_PIN=34, COOL_LOW_PIN=13, COOL_HIGH_PIN=14;
static constexpr uint8_t LED_LOW_PIN=18, LED_HIGH_PIN=19, PUMP_PIN=16;
static constexpr uint8_t TEST_LED_PIN=2; // Board LED mirrors light index 0 (reception/command indicator)
static_assert(TEST_LED_PIN==2,"Diagnostic LED pin must remain GPIO2");
static constexpr uint8_t KEY_OFF_PIN=4, KEY_LOW_PIN=17, KEY_HIGH_PIN=23;
static constexpr int32_t CONFIG_LIMIT=12000;
static uint32_t tempInvalidSince=0;

WebServer server(80);
File indexUploadFile;
bool indexUploadFailed=false;
size_t indexUploadBytes=0;
SuperDMZ deltaTunnel;
Preferences wifiPrefs;
bool wifiPrefsReady=false;
Preferences tunnelPrefs;
Preferences authPrefs;
Preferences timePrefs;
DynamicJsonDocument configStore(32768);

bool timeValid=false, fsReady=false;
String timeSource="none";
bool ntpConfigured=false;
volatile bool ntpSyncEvent=false;
void onNtpTimeSync(struct timeval* tv){(void)tv;ntpSyncEvent=true;}
int16_t timezoneOffsetMinutes=0;
String wifiMode="ap", wifiSsid="", wifiPassword="";
bool wifiSetupDone=false, pendingWifiApply=false;
// STA reconnect is event-driven; the setup AP remains enabled throughout.
std::atomic<bool> wifiStaDisconnectedEvent{false}, wifiStaGotIpEvent{false};
bool wifiRetryPending=false;
uint32_t wifiRetryAt=0, wifiRetryDelayMs=5000;
String tunnelToken="";
String configuredTunnelUrl=""; // Installer-provided HTTPS endpoint; used for phone pairing when the tunnel provider URL is fixed.
String apiPassword=""; // Unique per-device API password; initialized from legacy AP password and rotated during installer pairing.
bool deltaTunnelStarted=false, pinscopeStarted=false, pinscopeStartAttempted=false, deltaMdnsStarted=false, pendingSystemRestart=false;
// Shared tunnel-health clock: prevents the status API and fallback service from disagreeing.
uint32_t wifiApplyAt=0, lastWifiRetry=0, tunnelRetryAt=0, systemRestartAt=0;
uint32_t pinscopeConnectingSince=0;
bool pinscopeConnectingClockStarted=false, pinscopeStalled=false;

bool lightOn[8]={false,false,false,false,false,false,false,false};
String lightName[8]={"لوستر پذیرایی ۱","لوستر پذیرایی ۲","اتاق خواب اول","اتاق خواب دوم","آشپزخانه","بالکن / پاسیو","چراغ ۷","چراغ ۸"};
uint64_t lightTimerEnd[8]={0,0,0,0,0,0,0,0};
String coolingMode="off";
bool pumpOn=false;
float ambientTemp=NAN;
uint64_t coolingTimerEnd=0;
uint64_t repeatPhaseEnd=0;
uint32_t repeatOnSec=0, repeatOffSec=0;
String repeatMode="slow", repeatPhase="on";
bool repeatEnabled=false;
bool autoEnabled=false;
float autoStart=28, autoStop=24;
String autoMode="slow";
String autoActiveId="";
uint32_t lastTempRead=0, lastScheduleCheck=0, lastStateSave=0, lastPersistRetry=0;
bool runtimeDirty=false;

bool keyStable[3]={HIGH,HIGH,HIGH}, keyRaw[3]={HIGH,HIGH,HIGH};
uint32_t keyChanged[3]={0,0,0};
bool scheduleLightState[8]={false,false,false,false,false,false,false,false};
bool scheduleLightOverride[8]={false,false,false,false,false,false,false,false};
bool scheduleCoolState=false;
bool scheduleCoolOverride=false;
bool manualCoolingOverride=false;
String activeScenarioId="";
bool scenarioBaselineValid=false;
bool scenarioBaselineManualOverride=false;
bool scenarioBaselinePump=false;
bool scenarioBaselineLights[8]={false,false,false,false,false,false,false,false};
String scenarioBaselineCooling="off";


#include "DeltaStorage.h"
#include "DeltaHardware.h"
#include "DeltaAutomation.h"
// Forward declaration required because DeltaHttp.h registers this callback.
void onDeltaWiFiEvent(arduino_event_id_t event);
void beginHomeWifiConnection(bool resetStation);
#include "DeltaHttp.h"

void serviceTimeSync();
void serviceTunnelAndMdns();
void onDeltaWiFiEvent(arduino_event_id_t event){
  if(event==ARDUINO_EVENT_WIFI_STA_DISCONNECTED)wifiStaDisconnectedEvent.store(true,std::memory_order_relaxed);
  else if(event==ARDUINO_EVENT_WIFI_STA_GOT_IP)wifiStaGotIpEvent.store(true,std::memory_order_relaxed);
}

// Reassert AP+STA before every station attempt. Some Wi-Fi operations or optional
// networking components can leave the station interface disconnected or mode changed.
void beginHomeWifiConnection(bool resetStation){
  if(wifiMode!="home" || !wifiSsid.length()) return;
  if(WiFi.getMode()!=WIFI_AP_STA) WiFi.mode(WIFI_AP_STA);
  if((WiFi.getMode() & WIFI_AP)==0){
    if(strlen(AP_PASSWORD)>=8) WiFi.softAP(AP_SSID,AP_PASSWORD); else WiFi.softAP(AP_SSID);
  }
  WiFi.setSleep(false);
  // Use one retry owner: do not race the core auto-reconnect with repeated disconnects.
  WiFi.setAutoReconnect(false);
  if(resetStation) WiFi.disconnect(false,false);
  wifiStaDisconnectedEvent.store(false,std::memory_order_relaxed);
  wifiStaGotIpEvent.store(false,std::memory_order_relaxed);
  Serial.printf("[DELTA] Connecting to saved home WiFi: %s\n",wifiSsid.c_str());
  WiFi.begin(wifiSsid.c_str(),wifiPassword.c_str());
  lastWifiRetry=millis();
  wifiRetryPending=false;
}

void setup(){
  Serial.begin(115200);
  delay(50);
  // Set safe relay states before starting other subsystems.
  pinMode(COOL_LOW_PIN,OUTPUT);pinMode(COOL_HIGH_PIN,OUTPUT);pinMode(PUMP_PIN,OUTPUT);digitalWrite(COOL_LOW_PIN,relayLevel(false));digitalWrite(COOL_HIGH_PIN,relayLevel(false));digitalWrite(PUMP_PIN,relayLevel(false));
  pinMode(LED_LOW_PIN,OUTPUT);pinMode(LED_HIGH_PIN,OUTPUT);pinMode(TEST_LED_PIN,OUTPUT);digitalWrite(LED_LOW_PIN,LOW);digitalWrite(LED_HIGH_PIN,LOW);
  // GPIO2 diagnostic: hold both logic levels long enough to reveal either LED polarity.
  digitalWrite(TEST_LED_PIN,HIGH);delay(700);
  digitalWrite(TEST_LED_PIN,LOW);delay(700);
  digitalWrite(TEST_LED_PIN,HIGH);delay(300);
  digitalWrite(TEST_LED_PIN,LOW);delay(300);
  pinMode(PT_D0_PIN,OUTPUT);pinMode(PT_D1_PIN,OUTPUT);pinMode(PT_TE_PIN,OUTPUT);digitalWrite(PT_D0_PIN,LOW);digitalWrite(PT_D1_PIN,LOW);digitalWrite(PT_TE_PIN,HIGH);pinMode(PT_A0_PIN,INPUT);pinMode(PT_A1_PIN,INPUT);pinMode(PT_A2_PIN,INPUT);
  pinMode(KEY_OFF_PIN,INPUT_PULLUP);pinMode(KEY_LOW_PIN,INPUT_PULLUP);pinMode(KEY_HIGH_PIN,INPUT_PULLUP);analogReadResolution(12);analogSetPinAttenuation(LM35_PIN,ADC_11db);
  timeValid=false; // No RTC: after reboot, NTP is attempted after home Wi-Fi connects; phone is the fallback.
  fsReady=LittleFS.begin(false);if(fsReady&&!LittleFS.exists("/index.html")&&LittleFS.exists("/index.bak"))LittleFS.rename("/index.bak","/index.html");loadConfigStore();loadLightConfig();loadRuntime();loadLightNames();
  wifiPrefsReady=wifiPrefs.begin("deltaWifi",false);tunnelPrefs.begin("deltaTunnel",false);authPrefs.begin("deltaAuth",false);apiPassword=authPrefs.getString("apiPass","");if(apiPassword.length()==0||apiPassword=="DeltaHome155"||apiPassword.length()<8||apiPassword.length()>64){apiPassword=API_DEFAULT_PASSWORD;authPrefs.putString("apiPass",apiPassword);}tunnelToken=tunnelPrefs.getString("token","");configuredTunnelUrl=tunnelPrefs.getString("url","");timePrefs.begin("deltaTime",false);timezoneOffsetMinutes=timePrefs.getInt("tzOffset",0);if(wifiPrefsReady){wifiMode=wifiPrefs.getString("mode","ap");wifiSsid=wifiPrefs.getString("ssid","");wifiPassword=wifiPrefs.getString("pass","");wifiSetupDone=wifiPrefs.getBool("setupDone",false);}else{Serial.println("WiFi NVS unavailable");}if(wifiMode!="home")wifiMode="ap";loadAutoConfig();restoreScenarioIfDeleted();
  startNetwork();
  // Capture the browser Origin header for strict multi-origin CORS handling.
  static const char* deltaRequestHeaders[] = {"Origin"};
  server.collectHeaders(deltaRequestHeaders,1);
  server.on("/",HTTP_GET,[]{
    if(!fsReady){server.send(503,"text/plain","LittleFS mount failed; storage was not formatted to protect saved data");return;}
    if(!LittleFS.exists("/index.html")){server.send(404,"text/plain","index.html not found; upload data/index.html to LittleFS");return;}
    File f=LittleFS.open("/index.html","r");
    server.streamFile(f,"text/html; charset=utf-8");f.close();
  });
  // Register OPTIONS explicitly for every API route. Do not authenticate
  // preflight: the browser has not sent Authorization at this stage.
  server.on("/api/v1/state",HTTP_OPTIONS,handleDeltaPreflight);
  server.on("/api/v1/config/state",HTTP_OPTIONS,handleDeltaPreflight);
  server.on("/api/v1/command",HTTP_OPTIONS,handleDeltaPreflight);
  server.on("/api/v1/config",HTTP_OPTIONS,handleDeltaPreflight);
  server.on("/api/v1/time",HTTP_OPTIONS,handleDeltaPreflight);
  server.on("/api/v1/wifi/scan",HTTP_OPTIONS,handleDeltaPreflight);
  server.on("/api/v1/files/index",HTTP_OPTIONS,handleDeltaPreflight);
  // Update only /index.html without formatting LittleFS or touching /config.json.
  server.on("/api/v1/files/index",HTTP_POST,[]{
    if(!requireApiAuth()){LittleFS.remove("/index.tmp");return;}
    if(indexUploadFailed||!LittleFS.exists("/index.tmp")){LittleFS.remove("/index.tmp");server.send(400,"application/json","{\"ok\":false,\"error\":\"index_upload_incomplete\"}");return;}
    File check=LittleFS.open("/index.tmp","r");size_t size=check?check.size():0;if(check)check.close();
    if(size<100000||size>900000||size!=indexUploadBytes){LittleFS.remove("/index.tmp");server.send(400,"application/json","{\"ok\":false,\"error\":\"index_upload_size_invalid\"}");return;}
    LittleFS.remove("/index.bak");bool hadIndex=LittleFS.exists("/index.html");
    if(hadIndex&&!LittleFS.rename("/index.html","/index.bak")){LittleFS.remove("/index.tmp");server.send(500,"application/json","{\"ok\":false,\"error\":\"index_backup_failed\"}");return;}
    if(!LittleFS.rename("/index.tmp","/index.html")){if(hadIndex&&LittleFS.exists("/index.bak"))LittleFS.rename("/index.bak","/index.html");server.send(500,"application/json","{\"ok\":false,\"error\":\"index_replace_failed\"}");return;}
    LittleFS.remove("/index.bak");String reply="{\"ok\":true,\"file\":\"index.html\",\"bytes\":";reply+=String(size);reply+=",\"config_preserved\":true}";server.send(200,"application/json",reply);
  },[]{
    HTTPUpload& upload=server.upload();
    if(upload.status==UPLOAD_FILE_START){
      indexUploadFailed=false;indexUploadBytes=0;if(indexUploadFile)indexUploadFile.close();
      if(!server.authenticate(API_USER,apiPassword.c_str())||upload.filename!="index.html"){indexUploadFailed=true;return;}
      LittleFS.remove("/index.tmp");indexUploadFile=LittleFS.open("/index.tmp","w");if(!indexUploadFile)indexUploadFailed=true;
    }else if(upload.status==UPLOAD_FILE_WRITE){
      if(!indexUploadFailed&&indexUploadFile){size_t written=indexUploadFile.write(upload.buf,upload.currentSize);if(written!=upload.currentSize)indexUploadFailed=true;else indexUploadBytes+=written;}
    }else if(upload.status==UPLOAD_FILE_END){
      if(indexUploadFile){indexUploadFile.flush();indexUploadFile.close();}
      if(indexUploadBytes!=upload.totalSize||indexUploadBytes<100000||indexUploadBytes>900000)indexUploadFailed=true;
    }else if(upload.status==UPLOAD_FILE_ABORTED){
      if(indexUploadFile)indexUploadFile.close();LittleFS.remove("/index.tmp");indexUploadFailed=true;
    }
  });
  server.on("/api/v1/state",HTTP_GET,[]{if(!requireApiAuth())return;sendState();});
  server.on("/api/v1/config/state",HTTP_GET,[]{if(!requireApiAuth())return;sendConfigState();});
  server.on("/api/v1/command",HTTP_POST,[]{if(!requireApiAuth())return;handleCommand();});
  server.on("/api/v1/config",HTTP_POST,[]{if(!requireApiAuth())return;handleConfig();});
  server.on("/api/v1/time",HTTP_POST,[]{if(!requireApiAuth())return;handleTime();});
  server.on("/api/v1/wifi/scan",HTTP_GET,[]{if(!requireApiAuth())return;handleWifiScan();});
  // Keep a fallback for future API routes and unknown OPTIONS paths.
  server.onNotFound([](){if(server.method()==HTTP_OPTIONS){handleDeltaPreflight();return;}sendDeltaCorsHeaders();server.send(404,"application/json","{\"ok\":false,\"error\":\"not_found\"}");});server.begin();
  // Outbound tunnel startup is deferred until the station has a real IP.
  // Starting it before STA association can interfere with AP+STA initialization.
  // Restore physical outputs from persistent state; all five modules receive a full snapshot.
  // Timers are evaluated after NTP or phone supplies valid time; until then saved absolute deadlines are retained.
  applyAllOutputs();syncLight1BoardLed();
}
void loop(){server.handleClient();
  if((WiFi.getMode() & WIFI_AP)==0){WiFi.mode(WIFI_AP_STA);if(strlen(AP_PASSWORD)>=8)WiFi.softAP(AP_SSID,AP_PASSWORD);else WiFi.softAP(AP_SSID);}

  // Start the optional outbound tunnel only after the saved home Wi-Fi has
  // associated. Keep the setup AP alive even if a tunnel library changes mode.
  if(WiFi.status()==WL_CONNECTED&&!pinscopeStartAttempted){
    pinscopeStartAttempted=true;
    pinscope_config_t pinscopeConfig = {};
    pinscopeConfig.project_key = PINSCOPE_PROJECT_KEY;
    pinscopeConfig.firmware_version = "273.0";
    pinscopeStarted = (pinscope_start(&pinscopeConfig) == 0);
    if((WiFi.getMode() & WIFI_AP)==0){WiFi.mode(WIFI_AP_STA);if(strlen(AP_PASSWORD)>=8)WiFi.softAP(AP_SSID,AP_PASSWORD);else WiFi.softAP(AP_SSID);}
    Serial.printf("[DELTA] Pinscope start after STA: %s\n",pinscopeStarted?"accepted":"failed");
  }
  serviceTunnelAndMdns();if(pendingSystemRestart&&int32_t(millis()-systemRestartAt)>=0){ESP.restart();}if(pendingWifiApply&&int32_t(millis()-wifiApplyAt)>=0){pendingWifiApply=false;applySavedStationCredentials();}
  // Allow a full association/DHCP window. Disconnect events may be emitted by
  // our own reset, so they must not continually postpone or restart attempts.
  if(wifiStaGotIpEvent.exchange(false,std::memory_order_relaxed)){
    wifiStaDisconnectedEvent.store(false,std::memory_order_relaxed);
    wifiRetryPending=false;wifiRetryDelayMs=5000;
    Serial.printf("[DELTA] Home WiFi IP: %s\n",WiFi.localIP().toString().c_str());
  }
  if(wifiStaDisconnectedEvent.exchange(false,std::memory_order_relaxed)){
    Serial.println("[DELTA] Home WiFi disconnected");
    // Retry promptly after a real disconnect; exponential backoff is applied
    // only if the next association attempt also fails.
    if(wifiMode=="home" && wifiSsid.length() && !pendingWifiApply &&
       (uint32_t)(millis()-lastWifiRetry)>8000UL){
      lastWifiRetry=millis()-wifiRetryDelayMs+1500UL;
    }
  }
  if(wifiMode=="home" && wifiSsid.length() && !pendingWifiApply && WiFi.status()!=WL_CONNECTED){
    uint32_t elapsed=(uint32_t)(millis()-lastWifiRetry);
    if(elapsed>=wifiRetryDelayMs){
      beginHomeWifiConnection(true);
      wifiRetryDelayMs=min(wifiRetryDelayMs*2UL,30000UL);
    }
  }
  serviceTimeSync();serviceRf();serviceCoolingTransition();syncLight1BoardLed();readTemperature();serviceKeys();uint32_t now=millis();if(now-lastScheduleCheck>=1000){lastScheduleCheck=now;evaluateSchedules();serviceTimers();}if(runtimeDirty&&now-lastPersistRetry>=5000){lastPersistRetry=now;saveRuntime();}delay(1);}
