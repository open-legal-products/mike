using namespace System.Windows.Automation

param(
    [Parameter(Mandatory)][long]$OwnerHandle,
    [Parameter(Mandatory)][string]$FilePath
)

$ErrorActionPreference = "Stop"
if ($OwnerHandle -eq 0 -or !(Test-Path -LiteralPath $FilePath -PathType Leaf)) {
    throw "Expected a live Electron window and an existing fixture file."
}

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
# The common dialog exposes different UI Automation IDs on different
# versions of Windows. Find the visible edit inside its file name combo
# and the default button using the native controls of this popup only.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class MikePicker {
    private delegate bool Visit(IntPtr window, IntPtr unused);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit visitor, IntPtr data);
    [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr window);
    [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint command);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr window, uint flags);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);

    private static string ClassName(IntPtr handle) {
        var name = new StringBuilder(128);
        GetClassName(handle, name, name.Capacity);
        return name.ToString();
    }

    public static IntPtr[] Controls(IntPtr dialog) {
        var field = IntPtr.Zero;
        var open = IntPtr.Zero;
        int candidates = 0;
        EnumChildWindows(dialog, (handle, unused) => {
            if (!IsWindowVisible(handle)) return true;
            var name = ClassName(handle);
            if (name == "Button" && GetDlgCtrlID(handle) == 1) open = handle; // IDOK
            if (name == "Edit" && ClassName(GetParent(handle)) == "ComboBox") {
                field = handle;
                candidates++;
            }
            return true;
        }, IntPtr.Zero);
        return new [] { candidates == 1 ? field : IntPtr.Zero, open };
    }
}
'@

$owner = [IntPtr]::new($OwnerHandle)
$timer = [Diagnostics.Stopwatch]::StartNew()
$waitingFor = "an enabled dialog owned by Electron"
while ($timer.Elapsed.TotalSeconds -lt 30) {
    Start-Sleep -Milliseconds 150
    # GW_ENABLEDPOPUP returns the owner itself when there is no enabled popup.
    $popup = [MikePicker]::GetWindow($owner, 6)
    if ($popup -eq [IntPtr]::Zero -or $popup -eq $owner) { continue }
    if ([MikePicker]::GetAncestor($popup, 3) -ne $owner) { continue } # GA_ROOTOWNER

    $dialog = [AutomationElement]::FromHandle($popup)
    if ($dialog.Current.ClassName -ne "#32770") { continue }

    $waitingFor = "a unique editable file name"
    $edit, $open = [MikePicker]::Controls($popup)
    if ($edit -eq [IntPtr]::Zero) { continue }
    $waitingFor = "the Open button"
    if ($open -eq [IntPtr]::Zero) { continue }

    $waitingFor = "the file name to be accepted"
    $field = [AutomationElement]::FromHandle($edit).GetCurrentPattern([ValuePattern]::Pattern)
    $field.SetValue($FilePath)
    if ($field.Current.Value -cne $FilePath) { continue }
    # BM_CLICK works for both ordinary and split Open buttons.
    if (![MikePicker]::PostMessage($open, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)) {
        throw "Could not click Open"
    }
    $waitingFor = "the Open dialog to close"
    while ($timer.Elapsed.TotalSeconds -lt 30) {
        if ([MikePicker]::GetWindow($owner, 6) -ne $popup) { exit 0 }
        Start-Sleep -Milliseconds 100
    }
}
throw "Timed out waiting for $waitingFor (Electron HWND $OwnerHandle)."
