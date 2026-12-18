import { useCallback, useLayoutEffect, useReducer, useRef, type Ref } from 'react';
import { Platform, TextInput, type TextInputInstance, type TextInputProps } from 'react-native';
import { settle } from './field';

type Props = Omit<TextInputProps, 'value' | 'defaultValue' | 'onChangeText'> & {
  value: string;
  onChangeText: (text: string) => void;
  ref?: Ref<TextInputInstance>;
};

/**
 * A text input whose typed text survives a render that arrives before its change event.
 *
 * On the web the element holds the text and React never writes it. After each render the field
 * compares the element with the app's text and writes only when that cannot lose typing. See
 * `settle`. Native inputs stay controlled.
 */
export function TextField({ value, onChangeText, ref, ...rest }: Props) {
  const web = Platform.OS === 'web';
  const node = useRef<TextInputInstance | null>(null);
  const known = useRef('');
  const [, recheck] = useReducer((count: number) => count + 1, 0);

  const attach = useCallback(
    (instance: TextInputInstance | null) => {
      node.current = instance;
      if (typeof ref !== 'function') {
        if (ref) ref.current = instance;
        return;
      }
      const cleanup = ref(instance);
      if (typeof cleanup !== 'function') return;
      // React calls a returned cleanup in place of the ref with null.
      return () => {
        node.current = null;
        cleanup();
      };
    },
    [ref],
  );

  const change = (text: string) => {
    known.current = text;
    onChangeText(text);
    // The app may keep its own text, at a length limit for example. Compare again either way.
    recheck();
  };

  useLayoutEffect(() => {
    if (!web) return;
    const element = node.current as unknown as HTMLInputElement | HTMLTextAreaElement | null;
    if (!element) return;
    const action = settle(element.value, value, known.current);
    if (action === 'write') element.value = value;
    if (action !== 'wait') {
      known.current = value;
      return;
    }
    // The change event normally follows in the same turn. If none does, the text got there
    // without one. Send the event, so that React records the text and calls the handler as it
    // does for typing, and the app never holds something other than what the field shows.
    const timer = setTimeout(() => {
      if ((node.current as unknown) !== element || element.value === known.current) return;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    }, 0);
    return () => clearTimeout(timer);
  });

  if (!web) return <TextInput ref={ref} value={value} onChangeText={onChangeText} {...rest} />;
  return <TextInput ref={attach} onChangeText={change} {...rest} />;
}
