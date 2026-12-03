<?php
// Installed by the control panel. Roundcube is reached only through the panel's proxy.
$config = [];
$config['db_dsnw'] = 'sqlite:////var/lib/cp-roundcube/roundcube.db?mode=0640';
$config['imap_host'] = 'localhost:143';
$config['smtp_host'] = 'tls://localhost:587';
$config['smtp_user'] = '%u';
$config['smtp_pass'] = '%p';
$config['smtp_conn_options'] = ['ssl' => ['verify_peer' => false, 'verify_peer_name' => false]];
$config['support_url'] = '';
$config['product_name'] = 'Webmail';
$config['des_key'] = file_get_contents('/var/lib/cp-roundcube/des_key');
$config['plugins'] = ['cp_autologin', 'managesieve', 'markasjunk', 'zipdownload'];
$config['skin'] = 'elastic';
$config['enable_spellcheck'] = false;
$config['temp_dir'] = '/var/lib/cp-roundcube/temp';
$config['log_dir'] = '/var/lib/cp-roundcube/logs';
$config['username_domain_forced'] = false;
$config['login_autocomplete'] = 0;
$config['session_lifetime'] = 120;
$config['use_https'] = !empty($_SERVER['HTTP_X_CP_HTTPS']);
$config['managesieve_host'] = 'localhost';
$config['managesieve_port'] = 4190;
$config['junk_mbox'] = 'Junk';
