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
Add-Type -Namespace Mike -Name Picker -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
'@

function Find-Control($parent, $property, $value) {
    $condition = [PropertyCondition]::new($property, $value)
    $parent.FindFirst([TreeScope]::Descendants, $condition)
}

$owner = [IntPtr]::new($OwnerHandle)
$automationId = [AutomationElement]::AutomationIdProperty
$controlType = [AutomationElement]::ControlTypeProperty
$timer = [Diagnostics.Stopwatch]::StartNew()
$waitingFor = "an enabled dialog owned by Electron"
while ($timer.Elapsed.TotalSeconds -lt 30) {
    Start-Sleep -Milliseconds 150
    # GW_ENABLEDPOPUP returns the owner itself when there is no enabled popup.
    $popup = [Mike.Picker]::GetWindow($owner, 6)
    if ($popup -eq [IntPtr]::Zero -or $popup -eq $owner) { continue }
    if ([Mike.Picker]::GetAncestor($popup, 3) -ne $owner) { continue } # GA_ROOTOWNER

    $dialog = [AutomationElement]::FromHandle($popup)
    if ($dialog.Current.ClassName -ne "#32770") { continue }

    # Use the common dialog's IDs, independent of the Windows display language.
    # Restrict the edit lookup to File name so it cannot select the address bar.
    $waitingFor = "the File name control"
    $edit = Find-Control $dialog $automationId "FileNameControlHost"
    if (!$edit) { $edit = Find-Control $dialog $automationId "1148" }
    if (!$edit) { continue }
    if ($edit.Current.ControlType -ne [ControlType]::Edit) {
        $edit = Find-Control $edit $controlType ([ControlType]::Edit)
    }
    if (!$edit -or !$edit.Current.IsEnabled) { continue }

    $waitingFor = "the Open button"
    # The default Open control can be exposed as a split button.
    $open = $dialog.FindFirst([TreeScope]::Descendants, [AndCondition]::new(
        [PropertyCondition]::new($automationId, "1"),
        [PropertyCondition]::new([AutomationElement]::ClassNameProperty, "Button")
    ))
    if (!$open) { continue }
    $waitingFor = "the file name to be accepted"
    $field = $edit.GetCurrentPattern([ValuePattern]::Pattern)
    $field.SetValue($FilePath)
    if ($field.Current.Value -cne $FilePath -or !$open.Current.IsEnabled) { continue }
    $open.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
    $waitingFor = "the Open dialog to close"
    while ($timer.Elapsed.TotalSeconds -lt 30) {
        if ([Mike.Picker]::GetWindow($owner, 6) -ne $popup) { exit 0 }
        Start-Sleep -Milliseconds 100
    }
}
throw "Timed out waiting for $waitingFor (Electron HWND $OwnerHandle)."
