import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

export type SideMenuItem = { label: string; active?: boolean; onPress: () => void };

/** Side drawer listing every option so nothing is hidden in scroll rows. */
export function SideMenu({ visible, title, items, onClose }: {
  visible: boolean; title: string; items: SideMenuItem[]; onClose: () => void;
}) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.drawer} testID="side-menu-drawer">
          <View style={styles.head}>
            <Text style={styles.title}>{title}</Text>
            <Pressable onPress={onClose} accessibilityLabel="Close menu" style={styles.close}>
              <Ionicons name="close" size={22} color={colors.onSurface} />
            </Pressable>
          </View>
          <ScrollView>
            {items.map((item) => (
              <Pressable key={item.label} testID={`side-menu-${item.label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`}
                onPress={() => { onClose(); item.onPress(); }}
                style={[styles.item, item.active && styles.itemActive]}>
                <Text style={[styles.itemText, item.active && styles.itemTextActive]}>{item.label}</Text>
              </Pressable>
            ))}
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
      <Ionicons name="menu" size={24} color={colors.brandPrimary} />
    </Pressable>
  );
}

const useStyles = makeStyles((colors) => ({
  backdrop: { flex: 1, flexDirection: "row", backgroundColor: "rgba(0,0,0,0.45)" },
  drawer: { width: "78%", maxWidth: 340, backgroundColor: colors.surface, padding: spacing.lg, gap: spacing.sm },
  head: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface },
  close: { padding: spacing.sm },
  item: { paddingVertical: spacing.md, paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, marginBottom: spacing.sm, backgroundColor: colors.surface },
  itemActive: { backgroundColor: colors.brandPrimary, borderColor: colors.brandPrimary },
  itemText: { fontFamily: fontFamily.semibold, fontSize: fontSize.base, color: colors.onSurface },
  itemTextActive: { color: colors.onBrandPrimary },
  button: { padding: spacing.sm, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface },
}));
