import './polyfills';
// Prioritize bippy side-effect
import 'bippy';

import { IS_CLIENT } from '~web/utils/constants';
import { scan } from './index';
import { installCompilerXray } from './new-outlines/compiler-xray';

if (IS_CLIENT) {
  scan();
  window.reactScan = scan;
  installCompilerXray();
}

export * from './core';
