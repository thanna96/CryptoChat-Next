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
      if (typeof ref === 'function') ref(instance);
      else if (ref) ref.current = instance;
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
    const element = node.current as unknown as { value: string } | null;
    if (!element) return;
    const action = settle(element.value, value, known.current);
    if (action === 'write') element.value = value;
    if (action !== 'wait') {
      known.current = value;
      return;
    }
    // The change event normally follows in the same turn. If none does, take the text from the
    // element, so that the app never holds something other than what the field shows.
    const timer = setTimeout(() => {
      if (node.current === (element as unknown) && element.value !== known.current) {
        change(element.value);
      }
    }, 0);
    return () => clearTimeout(timer);
  });

  if (!web) return <TextInput ref={ref} value={value} onChangeText={onChangeText} {...rest} />;
  return <TextInput ref={attach} onChangeText={change} {...rest} />;
}
