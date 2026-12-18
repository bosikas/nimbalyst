import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import * as JSXDevRuntime from 'react/jsx-dev-runtime';
import * as ExtensionSDK from '@nimbalyst/extension-sdk';
import { MaterialSymbol } from '@nimbalyst/runtime/ui/icons/MaterialSymbol';
import { navigateToTrackerReference } from '@nimbalyst/runtime';

export default {
  'react-dom': ReactDOM,
  'react-dom/client': ReactDOMClient,
  'react/jsx-dev-runtime': JSXDevRuntime,
  '@nimbalyst/extension-sdk': ExtensionSDK,
  '@nimbalyst/runtime': { navigateToTrackerReference, MaterialSymbol },
};
