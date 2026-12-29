; x.erp Windows 安装包（Inno Setup 6）。由 windows\build-windows.ps1 调用，传入 AppVersion / StageDir / OutDir
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{6A7E2C51-3B9D-4F0A-9E21-58C4D7B0A3F2}
AppName=x.erp
AppVersion={#AppVersion}
AppVerName=x.erp {#AppVersion}
AppPublisher=x.erp
AppPublisherURL=http://101.201.141.121/xerp/
AppSupportURL=https://github.com/Zyc009234/x.erp/issues
DefaultDirName={autopf}\x.erp
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutDir}
OutputBaseFilename=xerp-{#AppVersion}-windows-x64-setup
SetupIconFile={#StageDir}\xerp.ico
UninstallDisplayIcon={app}\xerp.ico
UninstallDisplayName=x.erp
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
ShowLanguageDialog=no

[Languages]
Name: "zh"; MessagesFile: "{#StageDir}\ChineseSimplified.isl"

[Files]
Source: "{#StageDir}\app\win-admin-recovery.js"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\app\security-config.js"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\app\ledger-paths.js"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\app\xerp-service.ps1"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\app\node.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\app\*"; DestDir: "{app}"; Excludes: "win-admin-recovery.js,security-config.js,ledger-paths.js,xerp-service.ps1,node.exe"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#StageDir}\xerp.ico"; DestDir: "{app}"; Flags: ignoreversion

[Dirs]
Name: "{commonappdata}\XERP"

[Icons]
Name: "{autoprograms}\x.erp\打开 x.erp"; Filename: "http://127.0.0.1:{code:GetPort}/"; IconFilename: "{app}\xerp.ico"
Name: "{autoprograms}\x.erp\数据目录"; Filename: "{commonappdata}\XERP"
Name: "{autoprograms}\x.erp\使用说明"; Filename: "{app}\使用说明.txt"
Name: "{autoprograms}\x.erp\卸载 x.erp"; Filename: "{uninstallexe}"
Name: "{autodesktop}\x.erp"; Filename: "http://127.0.0.1:{code:GetPort}/"; IconFilename: "{app}\xerp.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "在桌面创建快捷方式"; GroupDescription: "快捷方式："

[Run]
Filename: "http://127.0.0.1:{code:GetPort}/"; Description: "打开 x.erp"; Flags: postinstall shellexec nowait skipifsilent; Check: ServiceStarted

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\xerp-service.ps1"" -Action uninstall -AppDir ""{app}"""; Flags: runhidden waituntilterminated; RunOnceId: "StopXerp"

[Code]
var
  ModePage: TInputOptionWizardPage;
  CfgPage: TInputQueryWizardPage;
  RecoveryPage: TWizardPage;
  RecoverySummaryMemo: TNewMemo;
  TargetAdminLabel: TNewStaticText;
  TargetAdminCombo: TNewComboBox;
  RecoveryPwdLabel: TNewStaticText;
  RecoveryPwdEdit: TPasswordEdit;
  RecoveryPwdConfirmLabel: TNewStaticText;
  RecoveryPwdConfirmEdit: TPasswordEdit;
  RecoveryConfirmCheck: TNewCheckBox;
  HasExistingData, Started: Boolean;
  InspectDone, InspectOk: Boolean;
  RecoveryMinPwdLen: Integer;
  PendingSecretDir: String;
  InspectSummaryText: String;
  InspectErrorText: String;
  InspectDefaultUser: String;
  InspectActiveAdmins: String;

function ServiceStarted(): Boolean;
begin
  Result := Started;
end;

function DataDir(): String;
begin
  Result := ExpandConstant('{commonappdata}\XERP');
end;

function DetectExistingData(): Boolean;
begin
  Result := FileExists(DataDir() + '\erp.db')
    or FileExists(DataDir() + '\registry.db')
    or DirExists(DataDir() + '\companies');
end;

function IsRecoveryMode(): Boolean;
begin
  Result := HasExistingData and (ModePage <> nil) and (ModePage.SelectedValueIndex = 1);
end;

function GetPort(Param: String): String;
begin
  Result := Trim(CfgPage.Values[0]);
end;

function GetKvValue(const Lines: TArrayOfString; const KeyName: String): String;
var
  I, EqPos: Integer;
  Prefix: String;
begin
  Result := '';
  Prefix := KeyName + '=';
  for I := 0 to GetArrayLength(Lines) - 1 do
  begin
    if Pos(Prefix, Lines[I]) = 1 then
    begin
      EqPos := Length(Prefix);
      Result := Copy(Lines[I], EqPos + 1, MaxInt);
      Exit;
    end;
  end;
end;

procedure ClearRecoveryInputs();
begin
  if RecoveryPwdEdit <> nil then RecoveryPwdEdit.Text := '';
  if RecoveryPwdConfirmEdit <> nil then RecoveryPwdConfirmEdit.Text := '';
  if RecoveryConfirmCheck <> nil then RecoveryConfirmCheck.Checked := False;
end;

function CleanupSecretPath(const PsScript, TargetPath: String): Boolean;
var
  Code: Integer;
begin
  Result := True;
  if TargetPath = '' then Exit;
  if (PsScript = '') or (not FileExists(PsScript)) then
  begin
    Result := (not DirExists(TargetPath)) and (not FileExists(TargetPath));
    Exit;
  end;
  Code := -1;
  Result := Exec('powershell.exe',
    '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action cleanup-secret -SecretPath "' + TargetPath + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code) and (Code = 0) and (not DirExists(TargetPath)) and (not FileExists(TargetPath));
end;

procedure PopulateAdminsCombo(const CsvAdmins, DefaultUser: String);
var
  Rest, Item: String;
  CommaPos, DefaultIdx, Idx: Integer;
begin
  TargetAdminCombo.Items.Clear;
  Rest := CsvAdmins;
  DefaultIdx := -1;
  Idx := 0;
  while Rest <> '' do
  begin
    CommaPos := Pos(',', Rest);
    if CommaPos > 0 then
    begin
      Item := Trim(Copy(Rest, 1, CommaPos - 1));
      Rest := Copy(Rest, CommaPos + 1, MaxInt);
    end else
    begin
      Item := Trim(Rest);
      Rest := '';
    end;
    if Item <> '' then
    begin
      TargetAdminCombo.Items.Add(Item);
      if (DefaultUser <> '') and (CompareText(Item, DefaultUser) = 0) then
        DefaultIdx := Idx;
      Idx := Idx + 1;
    end;
  end;
  if TargetAdminCombo.Items.Count > 0 then
  begin
    if DefaultIdx >= 0 then TargetAdminCombo.ItemIndex := DefaultIdx
    else TargetAdminCombo.ItemIndex := 0;
  end;
end;

procedure ExtractInspectRuntime();
begin
  if not FileExists(ExpandConstant('{tmp}\win-admin-recovery.js')) then
    ExtractTemporaryFile('win-admin-recovery.js');
  if not FileExists(ExpandConstant('{tmp}\security-config.js')) then
    ExtractTemporaryFile('security-config.js');
  if not FileExists(ExpandConstant('{tmp}\ledger-paths.js')) then
    ExtractTemporaryFile('ledger-paths.js');
  if not FileExists(ExpandConstant('{tmp}\xerp-service.ps1')) then
    ExtractTemporaryFile('xerp-service.ps1');
  if not FileExists(ExpandConstant('{tmp}\node.exe')) then
    ExtractTemporaryFile('node.exe');
end;

procedure RunDataInspection();
var
  OutFile, PsScript, Params: String;
  Lines: TArrayOfString;
  Code, SummaryCount, I: Integer;
  Buf, LineVal: String;
begin
  InspectDone := True;
  InspectOk := False;
  InspectErrorText := '';
  InspectSummaryText := '';
  InspectDefaultUser := '';
  InspectActiveAdmins := '';
  RecoveryMinPwdLen := 12;
  TargetAdminCombo.Items.Clear;

  try
    ExtractInspectRuntime();
  except
    InspectErrorText := '无法释放本机检测组件，请确认临时目录权限。';
    RecoverySummaryMemo.Text := InspectErrorText;
    Exit;
  end;

  OutFile := ExpandConstant('{tmp}\xerp-inspect.txt');
  PsScript := ExpandConstant('{tmp}\xerp-service.ps1');
  DeleteFile(OutFile);
  Params := '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action inspect-data -AppDir "' + ExpandConstant('{tmp}') + '" -DataDir "' + DataDir() + '" -OutFile "' + OutFile + '"';
  Code := -1;
  if not Exec('powershell.exe', Params, '', SW_HIDE, ewWaitUntilTerminated, Code) then
  begin
    InspectErrorText := '无法启动本机数据检测脚本。';
    RecoverySummaryMemo.Text := InspectErrorText;
    Exit;
  end;
  if not LoadStringsFromFile(OutFile, Lines) then
  begin
    InspectErrorText := '未能读取数据检测结果（退出码 ' + IntToStr(Code) + '）。';
    RecoverySummaryMemo.Text := InspectErrorText;
    Exit;
  end;
  DeleteFile(OutFile);

  RecoveryMinPwdLen := StrToIntDef(GetKvValue(Lines, 'MIN_PWD_LEN'), 12);
  if RecoveryMinPwdLen < 12 then RecoveryMinPwdLen := 12;
  InspectDefaultUser := GetKvValue(Lines, 'DEFAULT_USER');
  InspectActiveAdmins := GetKvValue(Lines, 'ACTIVE_ADMINS');
  InspectErrorText := GetKvValue(Lines, 'ERROR');
  InspectOk := (GetKvValue(Lines, 'OK') = '1') and (GetKvValue(Lines, 'INTEGRITY_OK') = '1') and (InspectActiveAdmins <> '');

  SummaryCount := StrToIntDef(GetKvValue(Lines, 'SUMMARY_COUNT'), 0);
  Buf := '';
  for I := 1 to SummaryCount do
  begin
    LineVal := GetKvValue(Lines, 'SUMMARY_' + IntToStr(I));
    if LineVal <> '' then
    begin
      if Buf <> '' then Buf := Buf + #13#10;
      Buf := Buf + LineVal;
    end;
  end;
  if Buf = '' then
  begin
    if InspectErrorText <> '' then Buf := '检测异常：' + InspectErrorText
    else Buf := '未获取到账套检测摘要。';
  end;
  InspectSummaryText := Buf;
  RecoverySummaryMemo.Text := InspectSummaryText;
  RecoveryPwdLabel.Caption := '新管理员密码（至少 ' + IntToStr(RecoveryMinPwdLen) + ' 位，输入将隐藏）：';
  PopulateAdminsCombo(InspectActiveAdmins, InspectDefaultUser);
  TargetAdminCombo.Enabled := InspectOk and (TargetAdminCombo.Items.Count > 0);
  RecoveryPwdEdit.Enabled := InspectOk;
  RecoveryPwdConfirmEdit.Enabled := InspectOk;
  RecoveryConfirmCheck.Enabled := InspectOk;
end;

procedure InitializeWizard();
var
  AfterCfgId: Integer;
begin
  HasExistingData := DetectExistingData();
  InspectDone := False;
  InspectOk := False;
  RecoveryMinPwdLen := 12;
  PendingSecretDir := '';

  if HasExistingData then
  begin
    ModePage := CreateInputOptionPage(wpSelectDir, '检测到已有业务数据',
      '请选择本次覆盖安装模式（默认正常升级，不改变原账号密码）。',
      '已检测到现有数据目录：' + DataDir() + '。' + #13#10 +
      '正常升级或取消安装均不会触发密码恢复，也不会影响现有数据与登录会话。',
      True, False);
    ModePage.Add('正常升级（保留原用户名和密码）');
    ModePage.Add('保留数据并重置管理员密码（仅忘记管理员密码时使用，需本机 Windows 管理员确认）');
    ModePage.SelectedValueIndex := 0;
    AfterCfgId := ModePage.ID;
  end else
    AfterCfgId := wpSelectDir;

  CfgPage := CreateInputQueryPage(AfterCfgId, '服务设置',
    'x.erp 会作为后台服务运行，开机自动启动，不用登录 Windows 也能使用。',
    '局域网里的其他电脑用浏览器访问「http://本机IP:端口」即可使用。' + #13#10 +
    '数据保存在 ' + DataDir() + '，卸载或升级都不会删除。');
  CfgPage.Add('服务端口：', False);
  CfgPage.Add('管理员密码（账号 admin，至少 6 位，建议 12 位以上）：', True);
  CfgPage.Add('再次输入密码：', True);
  CfgPage.Values[0] := GetPreviousData('Port', '8686');
  if HasExistingData then
  begin
    CfgPage.Edits[1].Enabled := False; CfgPage.Edits[2].Enabled := False;
    CfgPage.PromptLabels[1].Caption := '管理员密码：正常升级将沿用原来的账号密码';
    CfgPage.PromptLabels[2].Caption := '';
    CfgPage.Edits[2].Visible := False;
  end;

  if HasExistingData then
  begin
    RecoveryPage := CreateCustomPage(CfgPage.ID, '保留数据并重置管理员密码',
      '仅重置所选启用状态的管理员账号，其余账号、角色、单据、库存、附件、备份及授权完整保留。');

    RecoverySummaryMemo := TNewMemo.Create(RecoveryPage);
    RecoverySummaryMemo.Parent := RecoveryPage.Surface;
    RecoverySummaryMemo.Left := 0;
    RecoverySummaryMemo.Top := 0;
    RecoverySummaryMemo.Width := RecoveryPage.SurfaceWidth;
    RecoverySummaryMemo.Height := ScaleY(92);
    RecoverySummaryMemo.ReadOnly := True;
    RecoverySummaryMemo.ScrollBars := ssVertical;
    RecoverySummaryMemo.Text := '正在检测现有账套与管理员账号...';

    TargetAdminLabel := TNewStaticText.Create(RecoveryPage);
    TargetAdminLabel.Parent := RecoveryPage.Surface;
    TargetAdminLabel.Left := 0;
    TargetAdminLabel.Top := RecoverySummaryMemo.Top + RecoverySummaryMemo.Height + ScaleY(8);
    TargetAdminLabel.Caption := '目标管理员账号（禁用账号不会出现在此处，也不会被隐式重新启用）：';

    TargetAdminCombo := TNewComboBox.Create(RecoveryPage);
    TargetAdminCombo.Parent := RecoveryPage.Surface;
    TargetAdminCombo.Left := 0;
    TargetAdminCombo.Top := TargetAdminLabel.Top + TargetAdminLabel.Height + ScaleY(3);
    TargetAdminCombo.Width := RecoveryPage.SurfaceWidth;
    TargetAdminCombo.Style := csDropDownList;

    RecoveryPwdLabel := TNewStaticText.Create(RecoveryPage);
    RecoveryPwdLabel.Parent := RecoveryPage.Surface;
    RecoveryPwdLabel.Left := 0;
    RecoveryPwdLabel.Top := TargetAdminCombo.Top + TargetAdminCombo.Height + ScaleY(8);
    RecoveryPwdLabel.Caption := '新管理员密码（至少 12 位，输入将隐藏）：';

    RecoveryPwdEdit := TPasswordEdit.Create(RecoveryPage);
    RecoveryPwdEdit.Parent := RecoveryPage.Surface;
    RecoveryPwdEdit.Left := 0;
    RecoveryPwdEdit.Top := RecoveryPwdLabel.Top + RecoveryPwdLabel.Height + ScaleY(3);
    RecoveryPwdEdit.Width := RecoveryPage.SurfaceWidth;
    RecoveryPwdEdit.Password := True;

    RecoveryPwdConfirmLabel := TNewStaticText.Create(RecoveryPage);
    RecoveryPwdConfirmLabel.Parent := RecoveryPage.Surface;
    RecoveryPwdConfirmLabel.Left := 0;
    RecoveryPwdConfirmLabel.Top := RecoveryPwdEdit.Top + RecoveryPwdEdit.Height + ScaleY(8);
    RecoveryPwdConfirmLabel.Caption := '再次输入新密码：';

    RecoveryPwdConfirmEdit := TPasswordEdit.Create(RecoveryPage);
    RecoveryPwdConfirmEdit.Parent := RecoveryPage.Surface;
    RecoveryPwdConfirmEdit.Left := 0;
    RecoveryPwdConfirmEdit.Top := RecoveryPwdConfirmLabel.Top + RecoveryPwdConfirmLabel.Height + ScaleY(3);
    RecoveryPwdConfirmEdit.Width := RecoveryPage.SurfaceWidth;
    RecoveryPwdConfirmEdit.Password := True;

    RecoveryConfirmCheck := TNewCheckBox.Create(RecoveryPage);
    RecoveryConfirmCheck.Parent := RecoveryPage.Surface;
    RecoveryConfirmCheck.Left := 0;
    RecoveryConfirmCheck.Top := RecoveryPwdConfirmEdit.Top + RecoveryPwdConfirmEdit.Height + ScaleY(10);
    RecoveryConfirmCheck.Width := RecoveryPage.SurfaceWidth;
    RecoveryConfirmCheck.Height := ScaleY(34);
    RecoveryConfirmCheck.Caption := '我确认已使用本机 Windows 管理员权限运行，仅重置所选管理员密码；旧登录会话将全部失效，重置前会自动备份。';
    RecoveryConfirmCheck.Checked := False;
  end;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if (RecoveryPage <> nil) and (PageID = RecoveryPage.ID) then
    Result := not IsRecoveryMode();
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if HasExistingData and (CurPageID = CfgPage.ID) then
  begin
    if IsRecoveryMode() then
      CfgPage.PromptLabels[1].Caption := '管理员密码：将在下一步进行本机管理员确认并设置新密码'
    else begin
      CfgPage.PromptLabels[1].Caption := '管理员密码：正常升级将沿用原来的账号密码';
      ClearRecoveryInputs();
    end;
  end;
  if (RecoveryPage <> nil) and (CurPageID = RecoveryPage.ID) then
  begin
    if not InspectDone then
      RunDataInspection();
  end;
end;

procedure RegisterPreviousData(PreviousDataKey: Integer);
begin
  SetPreviousData(PreviousDataKey, 'Port', GetPort(''));
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  P: Integer;
  TargetUser: String;
begin
  Result := True;
  if (ModePage <> nil) and (CurPageID = ModePage.ID) then
  begin
    if ModePage.SelectedValueIndex = 0 then
      ClearRecoveryInputs();
  end;
  if CurPageID = CfgPage.ID then
  begin
    P := StrToIntDef(Trim(CfgPage.Values[0]), 0);
    if (P < 1024) or (P > 65535) then
    begin
      MsgBox('端口需在 1024 ~ 65535 之间，一般用默认的 8686 即可。', mbError, MB_OK);
      Result := False; Exit;
    end;
    if not HasExistingData then
    begin
      if Length(CfgPage.Values[1]) < 6 then
      begin
        MsgBox('管理员密码至少 6 位（建议 12 位以上）。', mbError, MB_OK);
        Result := False; Exit;
      end;
      if CfgPage.Values[1] <> CfgPage.Values[2] then
      begin
        MsgBox('两次输入的密码不一致。', mbError, MB_OK);
        Result := False; Exit;
      end;
    end;
  end;
  if (RecoveryPage <> nil) and (CurPageID = RecoveryPage.ID) then
  begin
    if (not IsAdmin) and (not IsAdminInstallMode) then
    begin
      MsgBox('保留数据并重置管理员密码需要本机 Windows 管理员权限，请右键以管理员身份重新运行安装程序。', mbError, MB_OK);
      Result := False; Exit;
    end;
    if (not InspectOk) or (TargetAdminCombo.ItemIndex < 0) then
    begin
      MsgBox('当前数据未通过检测或没有可恢复的启用管理员账号，已拒绝重置。' + #13#10 + InspectErrorText, mbError, MB_OK);
      Result := False; Exit;
    end;
    if (Trim(RecoveryPwdEdit.Text) = '') or (Length(RecoveryPwdEdit.Text) < RecoveryMinPwdLen) then
    begin
      MsgBox('新管理员密码长度不足或全为空白，请至少输入 ' + IntToStr(RecoveryMinPwdLen) + ' 位密码。', mbError, MB_OK);
      Result := False; Exit;
    end;
    if RecoveryPwdEdit.Text <> RecoveryPwdConfirmEdit.Text then
    begin
      MsgBox('两次输入的新密码不一致。', mbError, MB_OK);
      Result := False; Exit;
    end;
    if not RecoveryConfirmCheck.Checked then
    begin
      MsgBox('请先勾选确认框，确认您以本机 Windows 管理员身份执行重置并已知晓旧会话将全部失效。', mbError, MB_OK);
      Result := False; Exit;
    end;
    TargetUser := TargetAdminCombo.Text;
    if MsgBox('即将执行保留数据并重置管理员密码：' + #13#10 +
      '目标账号：' + TargetUser + #13#10 +
      '重置前将自动备份全部数据库；重置后该账号在相关账套中的旧会话将全部失效；禁用账号不会被重新启用。' + #13#10 +
      '确认继续吗？', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then
    begin
      Result := False; Exit;
    end;
  end;
end;

// 升级前先停掉正在运行的服务，否则 node.exe 被占用无法覆盖
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
  Old: String;
begin
  Result := '';
  if RegQueryStringValue(HKLM, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{6A7E2C51-3B9D-4F0A-9E21-58C4D7B0A3F2}_is1', 'InstallLocation', Old) then
    if FileExists(AddBackslash(Old) + 'xerp-service.ps1') then
      Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + AddBackslash(Old) + 'xerp-service.ps1" -Action stop -AppDir "' + RemoveBackslash(Old) + '"', '', SW_HIDE, ewWaitUntilTerminated, Code);
end;

function PerformAdminRecovery(var BackupDirOut, ErrorOut: String; var RolledBackOut, CleanupOkOut: Boolean): Boolean;
var
  PsScript, DirOutFile, ResultFile, SecretDir, SecretFile, TargetUser: String;
  DirLines, ResLines, PwdLines: TArrayOfString;
  Code: Integer;
  CleanupOk: Boolean;
begin
  Result := False;
  BackupDirOut := '';
  ErrorOut := '';
  RolledBackOut := False;
  CleanupOkOut := False;
  PsScript := ExpandConstant('{app}\xerp-service.ps1');
  DirOutFile := ExpandConstant('{tmp}\xerp-secret-dir.txt');
  ResultFile := ExpandConstant('{tmp}\xerp-recovery-result.txt');
  DeleteFile(DirOutFile);
  DeleteFile(ResultFile);

  // 1. 创建仅 Administrators/SYSTEM 可读写的临时目录
  Code := -1;
  if (not Exec('powershell.exe',
      '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action prepare-secret-dir -DataDir "' + DataDir() + '" -OutFile "' + DirOutFile + '"',
      '', SW_HIDE, ewWaitUntilTerminated, Code)) or (Code <> 0) or (not LoadStringsFromFile(DirOutFile, DirLines)) or (GetArrayLength(DirLines) = 0) then
  begin
    ClearRecoveryInputs();
    ErrorOut := '无法创建受保护的临时凭据目录，请确认本机管理员权限及数据目录 ACL。';
    Exit;
  end;
  DeleteFile(DirOutFile);
  SecretDir := Trim(DirLines[0]);
  PendingSecretDir := SecretDir;
  SecretFile := AddBackslash(SecretDir) + 'pwd.tmp';

  // 2. 写入临时密文并立刻清空向导内存输入框
  SetArrayLength(PwdLines, 1);
  PwdLines[0] := RecoveryPwdEdit.Text;
  TargetUser := TargetAdminCombo.Text;
  if not SaveStringsToUTF8FileWithoutBOM(SecretFile, PwdLines, False) then
  begin
    PwdLines[0] := '';
    ClearRecoveryInputs();
    if CleanupSecretPath(PsScript, SecretDir) then
      PendingSecretDir := '';
    ErrorOut := '写入临时凭据文件失败，已中止重置。';
    Exit;
  end;
  PwdLines[0] := '';
  ClearRecoveryInputs();

  // 3. 调用停服恢复（PowerShell 读取后立即覆零删除临时文件，通过 stdin 传入 node，绝不写入日志）
  Code := -1;
  Exec('powershell.exe',
    '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action recover-admin -AppDir "' + ExpandConstant('{app}') + '" -DataDir "' + DataDir() + '" -Username "' + TargetUser + '" -SecretFile "' + SecretFile + '" -ResultFile "' + ResultFile + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code);

  // 双重清理受保护临时目录并强制校验成功（P1-W6：清理失败绝不报成功）
  CleanupOk := CleanupSecretPath(PsScript, SecretDir) and (not DirExists(SecretDir)) and (not FileExists(SecretFile));
  if CleanupOk then
    PendingSecretDir := '';
  CleanupOkOut := CleanupOk;

  if LoadStringsFromFile(ResultFile, ResLines) then
  begin
    BackupDirOut := GetKvValue(ResLines, 'BACKUP_DIR');
    ErrorOut := GetKvValue(ResLines, 'ERROR');
    RolledBackOut := (GetKvValue(ResLines, 'ROLLED_BACK') = '1');
    if GetKvValue(ResLines, 'CLEANUP_OK') = '0' then
      CleanupOkOut := False;
    Result := (Code = 0) and (GetKvValue(ResLines, 'OK') = '1') and CleanupOkOut;
    if not CleanupOkOut then
    begin
      Result := False;
      ErrorOut := '临时凭据文件或目录未能确认彻底删除，已阻止报成功并暂停启动服务。';
    end;
  end else
  begin
    Result := False;
    CleanupOkOut := False;
    if not CleanupOk then
      ErrorOut := '未获取到恢复结果文件且临时凭据未能确认删除（退出码 ' + IntToStr(Code) + '）。'
    else
      ErrorOut := '未获取到恢复结果文件（退出码 ' + IntToStr(Code) + '）。';
  end;
  DeleteFile(ResultFile);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Lines: TArrayOfString;
  Code: Integer;
  BackupDir, ErrMsg, PsScript: String;
  Recovered, RolledBack, CleanupOk: Boolean;
begin
  if CurStep = ssPostInstall then
  begin
    PsScript := ExpandConstant('{app}\xerp-service.ps1');
    if IsRecoveryMode() then
    begin
      Recovered := PerformAdminRecovery(BackupDir, ErrMsg, RolledBack, CleanupOk);
      if not Recovered then
      begin
        if RolledBack and CleanupOk and (PendingSecretDir = '') and (not FileExists(DataDir() + '\.admin-recovery-state.json')) and (not FileExists(DataDir() + '\.deployment-migration-state.json')) then
        begin
          // 已确认回滚成功且无残留事务状态文件：按原账号密码重启升级后的服务，避免业务中断，但明确提示密码未变
          Code := -1;
          Started := Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action install -AppDir "' + ExpandConstant('{app}') + '" -DataDir "' + DataDir() + '" -Port ' + GetPort(''), '', SW_HIDE, ewWaitUntilTerminated, Code);
          Started := Started and (Code = 0);
          SuppressibleMsgBox('管理员密码重置失败，已自动回滚全部数据库，原密码和业务数据保持不变。' + #13#10 +
            '原因：' + ErrMsg + #13#10 +
            '备份目录：' + BackupDir, mbError, MB_OK, IDOK);
        end else
        begin
          Started := False;
          SuppressibleMsgBox('管理员密码重置失败，且未确认自动回滚/临时清理完成或存在残留状态文件（.admin-recovery-state.json / .deployment-migration-state.json / .recovery-tmp-*），已暂停启动服务以免扩大影响。' + #13#10 +
            '原因：' + ErrMsg + #13#10 +
            '请不要强制删除数据，联系管理员执行 recover-rollback 或查看备份目录：' + BackupDir + ' 及日志 ' + DataDir() + '\install.log 核对后再启动。', mbError, MB_OK, IDOK);
        end;
        Exit;
      end;
      Code := -1;
      Started := Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action install -AppDir "' + ExpandConstant('{app}') + '" -DataDir "' + DataDir() + '" -Port ' + GetPort(''), '', SW_HIDE, ewWaitUntilTerminated, Code);
      Started := Started and (Code = 0);
      if not Started then
        SuppressibleMsgBox('x.erp 服务未能启动，请查看安装日志 ' + DataDir() + '\install.log 及服务端日志目录 ' + DataDir() + '\logs 排查原因，排除问题后重新运行安装程序。', mbError, MB_OK, IDOK)
      else
        SuppressibleMsgBox('已保留全部业务数据并成功重置管理员密码，旧登录会话已全部失效。' + #13#10 +
          '恢复前一致性备份保存在：' + BackupDir, mbInformation, MB_OK, IDOK);
      Exit;
    end;

    Code := -1;
    Started := Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + PsScript + '" -Action install -AppDir "' + ExpandConstant('{app}') + '" -DataDir "' + DataDir() + '" -Port ' + GetPort(''), '', SW_HIDE, ewWaitUntilTerminated, Code);
    Started := Started and (Code = 0);
    if not Started then
      SuppressibleMsgBox('x.erp 服务未能启动，请查看安装日志 ' + DataDir() + '\install.log 及服务端日志目录 ' + DataDir() + '\logs 排查原因，排除问题后重新运行安装程序。', mbError, MB_OK, IDOK);
  end;

  // 首次安装：先创建空密码文件并收紧 ACL，再写入管理员密码并二次校验 ACL；任何失败均中止并清理
  if (CurStep = ssInstall) and (not HasExistingData) then
  begin
    ForceDirectories(DataDir());
    if not FileExists(ExpandConstant('{tmp}\xerp-service.ps1')) then
      ExtractTemporaryFile('xerp-service.ps1');
    Code := -1;
    if (not Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\xerp-service.ps1') + '" -Action prepare-init-password -DataDir "' + DataDir() + '"', '', SW_HIDE, ewWaitUntilTerminated, Code)) or (Code <> 0) then
      RaiseException('无法预先保护初始管理员密码文件权限，安装已安全停止。请以本机管理员权限运行并检查数据目录权限。');
    SetArrayLength(Lines, 1); Lines[0] := CfgPage.Values[1];
    if not SaveStringsToUTF8FileWithoutBOM(DataDir() + '\admin-password.txt', Lines, False) then
    begin
      Lines[0] := '';
      if not CleanupSecretPath(ExpandConstant('{tmp}\xerp-service.ps1'), DataDir() + '\admin-password.txt') then
        RaiseException('管理员密码写入失败且临时文件未能确认清除，安装已阻断。请手动检查并删除数据目录下 admin-password.txt 后重试。');
      RaiseException('管理员密码写入失败，安装已停止。请检查数据目录权限。');
    end;
    Lines[0] := '';
    Code := -1;
    if (not Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\xerp-service.ps1') + '" -Action protect-init-password -DataDir "' + DataDir() + '"', '', SW_HIDE, ewWaitUntilTerminated, Code)) or (Code <> 0) then
    begin
      if not CleanupSecretPath(ExpandConstant('{tmp}\xerp-service.ps1'), DataDir() + '\admin-password.txt') then
        RaiseException('初始管理员密码文件权限收紧失败且临时文件未能确认清除，安装已阻断。请手动检查并删除数据目录下 admin-password.txt 后重试。');
      RaiseException('初始管理员密码文件权限收紧失败，安装已安全停止并清理临时文件。');
    end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
    MsgBox('x.erp 已卸载。业务数据仍保留在 ' + ExpandConstant('{commonappdata}\XERP') + '，重新安装即可继续使用；确定不要了可以手动删除该文件夹。', mbInformation, MB_OK);
end;

procedure DeinitializeSetup();
var
  PsScript: String;
begin
  ClearRecoveryInputs();
  if PendingSecretDir <> '' then
  begin
    PsScript := ExpandConstant('{app}\xerp-service.ps1');
    if not FileExists(PsScript) then
      PsScript := ExpandConstant('{tmp}\xerp-service.ps1');
    if CleanupSecretPath(PsScript, PendingSecretDir) and (not DirExists(PendingSecretDir)) then
      PendingSecretDir := ''
    else
      Log('DeinitializeSetup warning: temporary secret directory cleanup was not confirmed: ' + PendingSecretDir);
  end;
  DeleteFile(ExpandConstant('{tmp}\xerp-inspect.txt'));
  DeleteFile(ExpandConstant('{tmp}\xerp-secret-dir.txt'));
  DeleteFile(ExpandConstant('{tmp}\xerp-recovery-result.txt'));
end;
