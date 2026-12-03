<?php
// Installed by the control panel. phpMyAdmin is served only through the panel's proxy
// (/3rdparty/phpMyAdmin/), which passes a short-lived MySQL login in X-CP-PMA-Auth.
// MySQL itself enforces what that login can see; this file only selects it.
$cpAuth = base64_decode($_SERVER['HTTP_X_CP_PMA_AUTH'] ?? '', true);
if ($cpAuth === false || strpos($cpAuth, ':') === false) {
    http_response_code(403);
    header('Content-Type: text/plain');
    exit("Open phpMyAdmin from your control panel.\n");
}
[$cpUser, $cpPass] = explode(':', $cpAuth, 2);
$cfg['Servers'] = [1 => [
    'auth_type' => 'config', 'host' => 'localhost', 'user' => $cpUser, 'password' => $cpPass,
    'AllowNoPassword' => false, 'AllowRoot' => false, 'hide_db' => '^(information_schema|performance_schema|sys)$',
]];
$cfg['ServerDefault'] = 1;
$cfg['TempDir'] = '/var/lib/cp-pma/tmp';
$cfg['UploadDir'] = '';
$cfg['SaveDir'] = '';
$cfg['PmaNoRelation_DisableWarning'] = true;
$cfg['ShowChgPassword'] = false;
$cfg['VersionCheck'] = false;
$cfg['SendErrorReports'] = 'never';
$cfg['LoginCookieValidity'] = 7200;
$cfg['ShowServerInfo'] = false;
unset($cpAuth, $cpUser, $cpPass);
