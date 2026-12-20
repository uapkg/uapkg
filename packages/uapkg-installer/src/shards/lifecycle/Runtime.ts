import { runtimeName, runtimeNamespace } from '#installer/shards/ShardCpp.ts';

export const lifecycleSource = 'src/lifecycle.cpp';

// The interface lives in the generated bindings. No dependency on Engine or the
// bootstrap plugin is introduced in the runtime or its consumers.
export const runtimeInterface = `#pragma once
#include "Modules/ModuleInterface.h"

class IUapkgRuntimeLifecycle : public IModuleInterface
{
public:
    virtual void BeginEngineServices() = 0;
    virtual void RequestEngineStop() = 0;
    virtual void EndEngineServices() = 0;
    bool SupportsDynamicReloading() override { return false; }
};
`;

const callbacks = ['Startup', 'EngineReady', 'EngineStopRequested', 'EngineStopping', 'ShutdownRequested', 'Shutdown'];

// Let C++ do the lookup after preprocessing the author's file. A declaration in
// the actual namespace hides the fallback provided by the using-directive.
// This runs at the very end of an isolated .cxx unit, never in a public header.
export function lifecycleDispatch(id: string) {
  const ns = runtimeNamespace(id);
  return `
namespace ${ns}::uapkg_defaults {
${callbacks.map((name) => `    inline void ${name}() {}`).join('\n')}
}
namespace ${ns} { using namespace uapkg_defaults; }
namespace ${ns}::uapkg_dispatch {
${callbacks.map((name) => `    void Call${name}() { static_cast<void(*)()>(&::${ns}::${name})(); }`).join('\n')}
}
`;
}

export function lifecycleModule(id: string, interfaceHeader: string, node: { name: string; version: string }) {
  const ns = runtimeNamespace(id);
  const module = runtimeName(id);
  return `#include "Modules/ModuleManager.h"
#include "UapkgLifecycleGuard.h"
${interfaceHeader}

namespace ${ns}::uapkg_dispatch {
${callbacks.map((name) => `    void Call${name}();`).join('\n')}
}
namespace ${ns}::lifecycle {
    static constinit UapkgGuard::FState State{TEXT("${node.name}@${node.version}")};
    ${module.toUpperCase()}_API bool IsStarted() { return State.Allows(false); }
    ${module.toUpperCase()}_API bool IsEngineReady() { return State.Allows(true); }
    ${module.toUpperCase()}_API bool IsEngineStopping() { return State.Current() >= UapkgGuard::EPhase::EngineStopping; }
    ${module.toUpperCase()}_API bool IsShutdownRequested() { return State.Current() >= UapkgGuard::EPhase::ShuttingDown; }
    ${module.toUpperCase()}_API bool Acquire(bool Engine, const char* Function, int Line)
    {
        return State.Acquire(Engine, Function, Line);
    }
    ${module.toUpperCase()}_API void Release(bool Engine) { --State.Calls(Engine); }
}

class F${module} final : public IUapkgRuntimeLifecycle
{
    using EPhase = UapkgGuard::EPhase;
    UapkgGuard::FState& State = ${ns}::lifecycle::State;
    bool EngineActive = false;

    void StartupModule() override
    {
        State.Phase = EPhase::Starting;
        ${ns}::uapkg_dispatch::CallStartup();
        State.Phase = EPhase::Started;
    }
    void BeginEngineServices() override
    {
        if (State.Phase.load() != EPhase::Started) return;
        ${ns}::uapkg_dispatch::CallEngineReady();
        EngineActive = true;
        State.Phase = EPhase::EngineReady;
    }
    void RequestEngineStop() override
    {
        auto Expected = EPhase::EngineReady;
        if (!State.Phase.compare_exchange_strong(Expected, EPhase::EngineStopping)) return;
        ${ns}::uapkg_dispatch::CallEngineStopRequested();
    }
    void EndEngineServices() override
    {
        if (!EngineActive) return;
        EngineActive = false;
        State.Drain(true);
        ${ns}::uapkg_dispatch::CallEngineStopping();
    }
    void RequestShutdown()
    {
        // A direct shutdown can bypass the engine exit delegate or the pre-unload pass.
        RequestEngineStop();
        if (State.Phase.load() >= EPhase::ShuttingDown) return;
        State.Phase = EPhase::ShuttingDown;
        ${ns}::uapkg_dispatch::CallShutdownRequested();
    }
    void PreUnloadCallback() override
    {
        // Unreal runs this pass for all automatic modules before ShutdownModule.
        UapkgGuard::CloseRuntimeCalls();
        RequestShutdown();
    }
    void ShutdownModule() override
    {
        RequestShutdown();
        EndEngineServices();
        State.Drain(false);
        ${ns}::uapkg_dispatch::CallShutdown();
        State.Phase = EPhase::Stopped;
    }
};
IMPLEMENT_MODULE(F${module}, ${module})
`;
}

// The order is topological for the whole graph. Target-specific private
// definitions restrict the explicit fallback to this module's active subset.
export function startHeader(modules: string[]) {
  return `#pragma once
#include "Modules/ModuleManager.h"
namespace uapkg {
    static inline void StartRuntimes()
    {
        check(IsInGameThread());
${modules
  .map(
    (name) => `#if defined(UAPKG_START_${name})
        FModuleManager::Get().LoadModuleChecked(FName(TEXT("${name}")));
#endif`,
  )
  .join('\n')}
    }
}
`;
}
