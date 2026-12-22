import 'boxicons/css/boxicons.min.css';
import '../styles.css';
import './phone.css';
import { startPhone } from './phone.ts';

const root = document.getElementById('phone-root');
if (root) startPhone(root);
