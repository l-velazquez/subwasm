import '@fontsource-variable/dm-sans/wght.css';
import './style.css';
import { keepForOffline } from './offline.js';
import { bindTheme } from './theme.js';

bindTheme();
keepForOffline();
