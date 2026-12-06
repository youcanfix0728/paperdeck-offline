[Setup]
AppId=Paperdeck.Reader
AppName=Paperdeck
AppPublisher=Paperdeck
AppVersion={#AppVersion}
VersionInfoVersion={#FileVersion}
VersionInfoProductVersion={#FileVersion}
VersionInfoProductTextVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Paperdeck
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
MinVersion=10.0.19045
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\Paperdeck.exe
OutputBaseFilename=Paperdeck-Setup-{#AppVersion}-x64
Compression=lzma2/fast
SolidCompression=yes
ChangesAssociations=yes
RestartApplications=no

[Languages]
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
Source: "{#PayloadRoot}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Tasks]
Name: "pdfAssociation"; Description: "Paperdeck을 PDF 연결 프로그램 목록에 추가"
Name: "startMenu"; Description: "시작 메뉴에 Paperdeck 추가"

[Icons]
Name: "{userprograms}\Paperdeck"; Filename: "{app}\Paperdeck.exe"; WorkingDir: "{app}"; Tasks: startMenu

[Registry]
Root: HKCU; Subkey: "Software\Classes\Paperdeck.Pdf"; ValueType: string; ValueData: "Paperdeck PDF"; Flags: uninsdeletekey; Tasks: pdfAssociation
Root: HKCU; Subkey: "Software\Classes\Paperdeck.Pdf\shell\open\command"; ValueType: string; ValueData: """{app}\Paperdeck.exe"" ""%1"""; Tasks: pdfAssociation
Root: HKCU; Subkey: "Software\Classes\.pdf\OpenWithProgids"; ValueType: string; ValueName: "Paperdeck.Pdf"; ValueData: ""; Flags: uninsdeletevalue; Tasks: pdfAssociation

[Run]
Filename: "{app}\Paperdeck.exe"; Description: "Paperdeck 열기"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\Paperdeck.exe"; Parameters: "--stop-installed"; Flags: runhidden; RunOnceId: "StopPaperdeck"

[Code]
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Launcher: String;
  ResultCode: Integer;
begin
  Result := '';
  Launcher := ExpandConstant('{app}\Paperdeck.exe');
  if FileExists(Launcher) then
  begin
    if not Exec(Launcher, '--stop-installed', ExpandConstant('{app}'), SW_HIDE,
      ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then
      Result := 'Paperdeck을 종료한 뒤 설치를 다시 시작하세요.';
  end;
end;
