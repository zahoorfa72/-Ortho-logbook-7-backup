import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Ionicons from "@react-native-vector-icons/ionicons";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

export type SideMenuItem = {
  label: string; active?: boolean; onPress: () => void;
  icon?: string; badge?: number; heading?: string;
};

/** Professional side drawer: compact icon rows grouped under headings.
 * This is the ONLY place listing all options — screens must not repeat
 * the same options in an outside button grid. */
export function SideMenu({ visible, title, subtitle, items, onClose }: {
  visible: boolean; title: string; subtitle?: string; items: SideMenuItem[]; onClose: () => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  let lastHeading = "";
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.backdrop}>
        <View style={[styles.drawer, { paddingTop: insets.top + spacing.md, paddingBottom: insets.bottom + spacing.md }]} testID="side-menu-drawer">
          <View style={styles.head}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>{title}</Text>
              {!!subtitle && <Text style={styles.subtitle}>{subtitle}</Text>}
            </View>
            <Pressable onPress={onClose} accessibilityLabel="Close menu" style={styles.close} testID="side-menu-close">
              <Ionicons name="close" size={20} color={colors.onSurface} />
            </Pressable>
          </View>
          <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ paddingBottom: spacing.lg }}>
            {items.map((item) => {
              const showHeading = item.heading && item.heading !== lastHeading;
              if (item.heading) lastHeading = item.heading;
              return (
                <View key={`${item.heading || ""}-${item.label}`}>
                  {showHeading && <Text style={styles.heading}>{item.heading}</Text>}
                  <Pressable testID={`side-menu-${item.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
                    onPress={() => { onClose(); setTimeout(() => item.onPress(), 280); }}
                    style={[styles.item, item.active && styles.itemActive]}>
                    <View style={[styles.iconWrap, item.active && styles.iconWrapActive]}>
                      <Ionicons name={(item.icon || "ellipse-outline") as any} size={18}
                        color={item.active ? colors.onBrandPrimary : colors.brandPrimary} />
                    </View>
                    <Text style={[styles.itemText, item.active && styles.itemTextActive]}>{item.label}</Text>
                    {!!item.badge && (
                      <View style={styles.badge}><Text style={styles.badgeText}>{item.badge}</Text></View>
                    )}
                    {item.active && <Ionicons name="checkmark" size={16} color={colors.brandPrimary} />}
                  </Pressable>
                </View>
              );
            })}
          </ScrollView>
        </View>
        <Pressable style={{ flex: 1 }} onPress={onClose} accessibilityLabel="Close menu background" />
      </View>
    </Modal>
  );
}

export function SideMenuButton({ onPress }: { onPress: () => void }) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <Pressable testID="side-menu-open" onPress={onPress} accessibilityLabel="Open side menu" style={styles.button}>
      <Ionicons name="menu" size={22} color={colors.brandPrimary} />
    </Pressable>
  );
}

const useStyles = makeStyles((colors) => ({
  backdrop: { flex: 1, flexDirection: "row", backgroundColor: "rgba(20,30,24,0.45)" },
  drawer: {
    width: "82%", maxWidth: 330, backgroundColor: colors.surface,
    paddingHorizontal: spacing.md, gap: spacing.sm,
    borderTopRightRadius: 20, borderBottomRightRadius: 20,
    shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 16, shadowOffset: { width: 4, height: 0 }, elevation: 12,
  },
  head: { flexDirection: "row", alignItems: "center", paddingBottom: spacing.sm, borderBottomWidth: 1, borderBottomColor: colors.border },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 2 },
  close: { width: 36, height: 36, borderRadius: 18, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceSecondary },
  heading: {
    fontFamily: fontFamily.bold, fontSize: 11, letterSpacing: 1.2, textTransform: "uppercase",
    color: colors.muted, marginTop: spacing.lg, marginBottom: spacing.xs, paddingHorizontal: spacing.sm,
  },
  item: { flexDirection: "row", alignItems: "center", gap: spacing.md, paddingVertical: 9, paddingHorizontal: spacing.sm, borderRadius: radius.md },
  itemActive: { backgroundColor: "#E4EFE6" },
  iconWrap: { width: 34, height: 34, borderRadius: 10, alignItems: "center", justifyContent: "center", backgroundColor: "#EEF4EF" },
  iconWrapActive: { backgroundColor: colors.brandPrimary },
  itemText: { flex: 1, fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  itemTextActive: { color: colors.brandPrimary },
  badge: { minWidth: 22, height: 22, borderRadius: 11, paddingHorizontal: 6, alignItems: "center", justifyContent: "center", backgroundColor: colors.error },
  badgeText: { fontFamily: fontFamily.bold, fontSize: 11, color: "#FFFFFF" },
  button: { width: 42, height: 42, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface },
}));
