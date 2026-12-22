#import <Foundation/Foundation.h>
#import <Capacitor/Capacitor.h>

// Register the OrbitCapture plugin with Capacitor's bridge.
// The Swift implementation is in OrbitCapturePlugin.swift.
CAP_PLUGIN(OrbitCapturePlugin, "OrbitCapture",
  CAP_PLUGIN_METHOD(configure, CAPPluginReturnPromise);
  CAP_PLUGIN_METHOD(startMonitoring, CAPPluginReturnPromise);
  CAP_PLUGIN_METHOD(stopMonitoring, CAPPluginReturnPromise);
  CAP_PLUGIN_METHOD(getQueueStatus, CAPPluginReturnPromise);
  CAP_PLUGIN_METHOD(flushQueue, CAPPluginReturnPromise);
  CAP_PLUGIN_METHOD(clearFailed, CAPPluginReturnPromise);
)
