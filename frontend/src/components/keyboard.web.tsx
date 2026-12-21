import { ScrollView } from "react-native";
// Web shim: browser scrolls focused inputs itself; keyboard-controller
// was ~1 MB of initial web JS for no web benefit.
export const KeyboardProvider = ({ children }: any) => <>{children}</>;
export function KeyboardAwareScrollView({ bottomOffset, extraKeyboardSpace, ...rest }: any) {
  return <ScrollView {...rest} />;
}
