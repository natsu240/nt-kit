# Windows 資格情報マネージャの汎用資格情報を名前で引いて標準出力に出す。
# 引数の順に1行ずつ出力し、見つからないものは空行を出す（行番号と引数の対応を保つため）。
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# CRED_TYPE_GENERIC (1) = cmdkey /generic: で登録される種類。
# CredentialManager モジュールは未インストールのため advapi32 を直接叩く。
Add-Type -Language CSharp -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WinCred {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  private struct CREDENTIAL {
    public uint Flags; public uint Type; public IntPtr TargetName; public IntPtr Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob; public uint Persist;
    public uint AttributeCount; public IntPtr Attributes; public IntPtr TargetAlias; public IntPtr UserName;
  }
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode, EntryPoint="CredReadW")]
  private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
  [DllImport("advapi32.dll")]
  private static extern void CredFree(IntPtr cred);
  public static string Read(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) { return null; }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      if (c.CredentialBlob == IntPtr.Zero) { return ""; }
      return Marshal.PtrToStringUni(c.CredentialBlob, (int)c.CredentialBlobSize / 2);
    } finally { CredFree(p); }
  }
}
"@

foreach ($target in $args) {
  $value = [WinCred]::Read($target)
  if ($null -eq $value) { Write-Output "" } else { Write-Output $value }
}
