import { diagnosticHeader, diagnosticSource } from '#installer/shards/lifecycle/Diagnostics.ts';

// The runtime owns the counters even for inline code compiled in an importing DLL.
// The automatic object must survive to the end of the caller's scope.
export function guardApi(ns: string, api: string) {
  return `#include "HAL/PreprocessorHelpers.h"
namespace ${ns}::lifecycle {
    ${api} bool IsStarted();
    ${api} bool IsEngineReady();
    ${api} bool IsEngineStopping();
    ${api} bool IsShutdownRequested();
    ${api} bool Acquire(bool Engine, const char* Function, int Line);
    ${api} void Release(bool Engine);
    struct FOperation final {
        const bool Engine;
        const bool Entered;
        FOperation(bool NeedsEngine, const char* Function, int Line)
            : Engine(NeedsEngine), Entered(Acquire(Engine, Function, Line)) {}
        FOperation(const FOperation&) = delete;
        FOperation& operator=(const FOperation&) = delete;
        ~FOperation() { if (Entered) Release(Engine); }
    };
}
`;
}

export function guardMacros(ns: string) {
  const guard = (engine: boolean) => {
    const name = 'UE_JOIN(UapkgOperation_, __LINE__)';
    return `const ::${ns}::lifecycle::FOperation ${name}(${engine}, __func__, __LINE__); if (!${name}.Entered) return __VA_ARGS__`;
  };
  return {
    'UAPKG_REQUIRE_STARTED(...)': guard(false),
    'UAPKG_REQUIRE_ENGINE_READY(...)': guard(true),
  };
}

// One Core-only project module shares the diagnostics queue and drain logic.
// Each resolved runtime owns its own constant-initialized state, including in monolithic builds.
export const guardModule = {
  'UapkgGuard/UapkgGuard.Build.cs': `using UnrealBuildTool;

public class UapkgGuard : ModuleRules
{
    public UapkgGuard(ReadOnlyTargetRules target) : base(target)
    {
        PublicDependencyModuleNames.Add("Core");
    }
}
`,
  'UapkgGuard/Public/UapkgLifecycleGuard.h': `#pragma once
#include "CoreTypes.h"
#include <atomic>

namespace UapkgGuard {
enum class EPhase : uint8 { Uninitialized, Starting, Started, EngineReady, EngineStopping, ShuttingDown, Stopped };

UAPKGGUARD_API void CloseEngineCalls();
UAPKGGUARD_API void CloseRuntimeCalls();

struct FState final
{
    const TCHAR* Package;
    std::atomic<EPhase> Phase{EPhase::Uninitialized};
    std::atomic<uint32> RuntimeCalls{0};
    std::atomic<uint32> EngineCalls{0};

    static bool Allows(EPhase Value, bool Engine)
    {
        return Value == EPhase::EngineReady || (!Engine && (Value == EPhase::Started || Value == EPhase::EngineStopping));
    }
    UAPKGGUARD_API EPhase Current() const;
    bool Allows(bool Engine) const { return Allows(Current(), Engine); }
    std::atomic<uint32>& Calls(bool Engine) { return Engine ? EngineCalls : RuntimeCalls; }
    UAPKGGUARD_API bool Acquire(bool Engine, const char* Function, int Line);
    UAPKGGUARD_API void Drain(bool Engine);
};

${diagnosticHeader}
}
`,
  'UapkgGuard/Private/UapkgGuard.cpp': `#include "UapkgLifecycleGuard.h"
#include "CoreMinimal.h"
#include "Async/TaskGraphInterfaces.h"
#include "Modules/ModuleManager.h"

namespace UapkgGuard {
${diagnosticSource}

// One process-wide gate in the Core-only support module. Closing it rejects
// re-entry into siblings and dependencies before their own callbacks run.
// Per-runtime phases and operation counts still belong to their owning DLLs.
static constinit std::atomic<EPhase> Closing{EPhase::Uninitialized};

void CloseEngineCalls()
{
    auto Expected = EPhase::Uninitialized;
    Closing.compare_exchange_strong(Expected, EPhase::EngineStopping);
}

void CloseRuntimeCalls()
{
    // Unreal can also call PreUnloadCallback for a single module outside
    // process exit. In that case only the module's local phase should change.
    if (IsEngineExitRequested() || Closing.load() == EPhase::EngineStopping)
        Closing.store(EPhase::ShuttingDown);
}

EPhase FState::Current() const
{
    const auto Local = Phase.load();
    if (Local < EPhase::Started || Local >= EPhase::ShuttingDown) return Local;
    const auto Gate = Closing.load();
    if (Gate == EPhase::ShuttingDown) return Gate;
    if (Gate == EPhase::EngineStopping && Local == EPhase::EngineReady) return Gate;
    return Local;
}

bool FState::Acquire(bool Engine, const char* Function, int Line)
{
    // Sequential consistency pairs the second phase read with close-then-drain.
    // A caller suspended before incrementing cannot enter after the drain sees zero.
    EPhase Value = Current();
    if (Allows(Value, Engine))
    {
        auto& Count = Calls(Engine);
        ++Count;
        Value = Current();
        if (Allows(Value, Engine)) return true;
        --Count;
    }
#if !NO_LOGGING
    Report(Package, Function, Line, Engine, Value);
#endif
    return false;
}

void FState::Drain(bool Engine)
{
    auto& Count = Calls(Engine);
    if (Count.load() == 0) return;
    double WarnAt = FPlatformTime::Seconds() + 1.0;
    while (Count.load() != 0)
    {
        // A worker can be awaiting a completion queued to the game thread.
        // Never recursively enter an already active named queue.
        if (IsInGameThread() && FTaskGraphInterface::IsRunning())
        {
            auto& Graph = FTaskGraphInterface::Get();
            if (!Graph.IsThreadProcessingTasks(ENamedThreads::GameThread))
                Graph.ProcessThreadUntilIdle(ENamedThreads::GameThread);
        }
        if (Count.load() == 0) break;
        const double Now = FPlatformTime::Seconds();
        if (Now >= WarnAt)
        {
            UE_LOG(LogTemp, Warning,
                TEXT("uapkg: %s is waiting for guarded %s work before %s() (%u active). Signal workers in %s(). Check for locks or waits on the game thread."),
                Package, Engine ? TEXT("engine") : TEXT("runtime"),
                Engine ? TEXT("EngineStopping") : TEXT("Shutdown"), Count.load(),
                Engine ? TEXT("EngineStopRequested") : TEXT("ShutdownRequested"));
            WarnAt = Now + 5.0;
        }
        // A timeout cannot make destruction of an in-use resource safe.
        FPlatformProcess::SleepNoStats(0.001f);
    }
}
}

IMPLEMENT_MODULE(FDefaultModuleImpl, UapkgGuard)
`,
};
