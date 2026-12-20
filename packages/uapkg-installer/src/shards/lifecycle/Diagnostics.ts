// This queue can be used from a global initializer, before the bootstrap or
// Unreal logging exists. Never keep a pointer into an author's DLL in a message.
export const diagnosticHeader = `struct FContext
{
    int32 Depth = -1;
    bool DefaultObject = false;
    bool DefaultSubobject = false;
    TCHAR Type[96]{};
};
using FCapture = void (*)(FContext&);
UAPKGGUARD_API void SetCapture(FCapture Provider);
UAPKGGUARD_API void Flush();`;

export const diagnosticSource = `#if !NO_LOGGING
struct FWarning
{
    TCHAR Package[192];
    char Function[96];
    int Line;
    bool Engine;
    EPhase Phase;
    FContext Context;
};
struct FSlot
{
    enum class EStatus : uint8 { Free, Writing, Ready };
    std::atomic<EStatus> Status{EStatus::Free};
    FWarning Message;
};
static constinit FSlot Queue[128]{};
static constinit std::atomic<uint32> Next{0}, Dropped{0}, Capturing{0};
static constinit std::atomic<FCapture> Capture{nullptr};

template<class Char, size_t N>
static void CopyLabel(Char (&Out)[N], const Char* In)
{
    size_t I = 0;
    while (I + 1 < N && In[I]) { Out[I] = In[I]; ++I; }
    Out[I] = 0;
}

static void Report(const TCHAR* Package, const char* Function, int Line, bool Engine, EPhase Phase)
{
    auto& Slot = Queue[Next.fetch_add(1) % UE_ARRAY_COUNT(Queue)];
    auto Expected = FSlot::EStatus::Free;
    if (!Slot.Status.compare_exchange_strong(Expected, FSlot::EStatus::Writing)) { ++Dropped; return; }
    FWarning& Message = Slot.Message;
    CopyLabel(Message.Package, Package);
    CopyLabel(Message.Function, Function);
    Message.Line = Line;
    Message.Engine = Engine;
    Message.Phase = Phase;
    Message.Context = {};
    // Detach clears the pointer first, then waits out readers that saw the old value.
    if (Capture.load())
    {
        ++Capturing;
        if (auto Provider = Capture.load()) Provider(Message.Context);
        --Capturing;
    }
    Slot.Status.store(FSlot::EStatus::Ready);
}

static const TCHAR* PhaseName(EPhase Phase)
{
    switch (Phase)
    {
        case EPhase::Uninitialized: return TEXT("Uninitialized");
        case EPhase::Starting: return TEXT("Starting");
        case EPhase::Started: return TEXT("Started");
        case EPhase::EngineReady: return TEXT("EngineReady");
        case EPhase::EngineStopping: return TEXT("EngineStopping");
        case EPhase::ShuttingDown: return TEXT("ShuttingDown");
        case EPhase::Stopped: return TEXT("Stopped");
    }
    return TEXT("Unknown");
}
#endif

void SetCapture(FCapture Provider)
{
#if !NO_LOGGING
    Capture.store(nullptr);
    while (Capturing.load()) FPlatformProcess::SleepNoStats(0.001f);
    Capture.store(Provider);
#endif
}

void Flush()
{
#if !NO_LOGGING
    // Only the bootstrap drains messages on the game thread.
    TSet<FString> Seen;
    for (auto& Slot : Queue)
    {
        if (Slot.Status.load() != FSlot::EStatus::Ready) continue;
        const FWarning Warning = Slot.Message;
        Slot.Status.store(FSlot::EStatus::Free);
        const FContext& C = Warning.Context;
        const TCHAR* Kind = C.Depth < 0 ? TEXT("constructor context unavailable") :
            C.DefaultObject ? TEXT("CDO constructor") : C.DefaultSubobject ? TEXT("CDO-owned subobject constructor") :
            C.Depth ? TEXT("UObject constructor") : TEXT("outside UObject construction");
        const FString Context = C.Depth > 0 ? FString::Printf(TEXT("%s %s, depth %d"), Kind, C.Type, C.Depth) : Kind;
        const FString Detail = FString::Printf(TEXT("%s %s (line %d) requires %s, observed %s (%s)"),
            Warning.Package, ANSI_TO_TCHAR(Warning.Function), Warning.Line, Warning.Engine ? TEXT("EngineReady") : TEXT("Started"),
            PhaseName(Warning.Phase), *Context);
        if (Seen.Contains(Detail)) continue;
        Seen.Add(Detail);
        const bool Stopping = Warning.Phase >= EPhase::EngineStopping;
        UE_LOG(LogTemp, Warning, TEXT("uapkg: %s. Skipped the call. %s"), *Detail,
            Stopping ? TEXT("Stop scheduling work before teardown.") :
            Warning.Engine ? TEXT("Defer until EngineReady returns. Avoid static initialization and CDO constructors.") :
            TEXT("Defer until Startup returns. Avoid static initialization and CDO constructors."));
    }
    if (const uint32 Count = Dropped.exchange(0))
        UE_LOG(LogTemp, Warning, TEXT("uapkg: Dropped %u additional lifecycle warnings. Check early or repeated calls."), Count);
#endif
}`;

// Only the bootstrap needs the optional UObject dependency. FUObjectThreadContext
// describes the current constructor and its outers, not arbitrary caller frames.
export const constructorCapture = `#if UAPKG_CAPTURE_CONSTRUCTORS
#include "UObject/UObjectThreadContext.h"

static void CaptureConstructor(UapkgGuard::FContext& Out)
{
    const auto* Context = FUObjectThreadContext::TryGet();
    Out.Depth = Context ? Context->IsInConstructor : 0;
    if (Out.Depth <= 0 || !Context->ConstructedObject) return;
    const UObject* Object = Context->ConstructedObject;
    Out.DefaultObject = Object->HasAnyFlags(RF_ClassDefaultObject);
    Out.DefaultSubobject = Object->IsTemplate(RF_ClassDefaultObject);
    FCString::Strncpy(Out.Type, *Object->GetClass()->GetName(), UE_ARRAY_COUNT(Out.Type));
}
#endif`;
