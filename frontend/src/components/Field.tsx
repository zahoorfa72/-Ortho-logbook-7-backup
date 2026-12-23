import React, { useState } from "react";
import { Pressable, TextInput, TextInputProps, View, Text } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";

import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

type Props = TextInputProps & {
  label: string;
  error?: string;
  testID?: string;
};

export function Field({ label, error, testID, style, secureTextEntry, ...rest }: Props) {
  const styles = useStyles();
  const { colors } = useTheme();
  const [visible, setVisible] = useState(false);
  const input = (
    <TextInput
      testID={testID}
      placeholderTextColor={colors.muted}
      secureTextEntry={!!secureTextEntry && !visible}
      style={[styles.input, !!secureTextEntry && styles.inputWithEye, !!error && styles.inputError, style]}
      {...rest}
    />
  );
  return (
    <View style={styles.wrap}>
      <Text style={styles.label}>{label}</Text>
      {secureTextEntry ? (
        <View style={styles.eyeWrap}>
          {input}
          <Pressable
            testID={testID ? testID + "-show-password" : "show-password"}
            accessibilityLabel={visible ? "Hide password" : "Show password"}
            onPress={() => setVisible((v) => !v)}
            style={styles.eyeBtn}
            hitSlop={8}
          >
            <Ionicons name={visible ? "eye-off-outline" : "eye-outline"} size={22} color={colors.muted} />
          </Pressable>
        </View>
      ) : input}
      {!!error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

const useStyles = makeStyles((colors) => ({
  wrap: { marginBottom: spacing.lg },
  label: {
    fontFamily: fontFamily.semibold,
    fontSize: fontSize.sm,
    color: colors.onSurfaceSecondary,
    marginBottom: spacing.xs,
  },
  eyeWrap: { position: "relative", justifyContent: "center" },
  eyeBtn: {
    position: "absolute",
    right: 6,
    top: 0,
    bottom: 0,
    width: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    fontFamily: fontFamily.regular,
    fontSize: fontSize.lg,
    color: colors.onSurface,
    minHeight: 50,
  },
  inputWithEye: { paddingRight: 52 },
  inputError: { borderColor: colors.error },
  error: {
    fontFamily: fontFamily.medium,
    fontSize: fontSize.sm,
    color: colors.error,
    marginTop: spacing.xs,
  },
}));
