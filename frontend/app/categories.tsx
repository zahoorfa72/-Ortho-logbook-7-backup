import { RouteErrorBoundary } from "@/src/components/error-boundary";
export const ErrorBoundary = RouteErrorBoundary;
import { useCallback, useMemo, useState } from "react";
import { useFocusEffect , router } from "expo-router";
import { ActivityIndicator, Alert, BackHandler, FlatList, Modal, Pressable, RefreshControl, Text, TextInput, View } from "react-native";
import Ionicons from "@react-native-vector-icons/ionicons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { api } from "@/src/api/client";
import { useAuth } from "@/src/auth/AuthContext";
import { useToast } from "@/src/components/toast";
import { Field } from "@/src/components/Field";
import { PrimaryButton } from "@/src/components/PrimaryButton";
import { SortMenu } from "@/src/components/SortMenu";
import { fontFamily, fontSize, makeStyles, radius, spacing, useTheme } from "@/src/theme";

type Category = { id: string; name: string; itemCount: number };

export default function InventoryCategories() {
  const styles = useStyles();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const toast = useToast();
  const qc = useQueryClient();
  const { user } = useAuth();
  const [search, setSearch] = useState("");
  const [categorySort, setCategorySort] = useState<"name-asc" | "name-desc" | "count-desc" | "count-asc">("name-asc");
  const [name, setName] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editCategory, setEditCategory] = useState<Category | null>(null);

  const returnToInventory = () => {
    // Dismiss back to the tab route instead of depending on a stale route stack,
    // and clear any category filter so Inventory lands on the full list.
    router.dismissTo({ pathname: "/(tabs)/inventory", params: { categoryId: undefined, categoryName: undefined } } as any);
  };

  // Register Android Back only while Categories is the focused screen.
  // Close the Edit modal / collapse the Add form first — exiting the whole
  // screen while the user is editing a category was the old behaviour.
  useFocusEffect(useCallback(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (editCategory) {
        setEditCategory(null);
        return true;
      }
      if (showAdd) {
        setShowAdd(false);
        return true;
      }
      returnToInventory();
      return true;
    });
    return () => subscription.remove();
  }, [editCategory, showAdd]));

  const q = useQuery<Category[]>({
    queryKey: ["inventory-categories"],
    queryFn: () => api.get<Category[]>("/inventory-categories"),
  });
  const inventoryQuery = useQuery<{ id: string; categoryId?: string; category?: string }[]>({
    queryKey: ["inventory"],
    queryFn: () => api.get<{ id: string; categoryId?: string; category?: string }[]>("/inventory"),
  });

  const add = useMutation({
    mutationFn: () => api.post<Category>("/inventory-categories", { name: name.trim() }),
    onSuccess: (category) => {
      qc.invalidateQueries({ queryKey: ["inventory-categories"] });
      setName("");
      setShowAdd(false);
      toast("Category added.", "success");
      router.dismissTo({ pathname: "/(tabs)/inventory", params: { categoryId: category.id, categoryName: category.name } } as any);
    },
    onError: (e: any) => toast(e?.message || "Could not add category.", "error"),
  });

  const update = useMutation({
    mutationFn: (category: Category) => api.put<Category>("/inventory-categories/" + category.id, { name: category.name.trim() }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["inventory-categories"] });
      qc.invalidateQueries({ queryKey: ["inventory"] });
      setEditCategory(null);
      toast("Category updated.", "success");
    },
    onError: (e:any) => toast(e?.message || "Could not update category.", "error"),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.del("/inventory-categories/" + id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["inventory-categories"] });
      void qc.invalidateQueries({ queryKey: ["inventory"] });
      toast("Category deleted.", "success");
    },
    onError: (e: any) => toast(e?.message || "Could not delete category.", "error"),
  });

  const list = useMemo(() => {
    const s = search.trim().toLowerCase();
    const items = (q.data || []).filter(c => !s || c.name.toLowerCase().includes(s));
    return [...items].sort((a, b) => {
      if (categorySort === "name-desc") return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: "base" });
      if (categorySort === "count-desc") return Number(b.itemCount) - Number(a.itemCount) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      if (categorySort === "count-asc") return Number(a.itemCount) - Number(b.itemCount) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
  }, [q.data, search, categorySort]);

  const create = () => {
    if (!name.trim()) {
      toast("Enter a category name.", "error");
      return;
    }
    add.mutate();
  };

  if (user?.role !== "admin") {
    return <View style={styles.center}><Text style={styles.emptyTitle}>Administrator permission required.</Text></View>;
  }

  return (
    <View style={styles.container}>
      <View style={[styles.header, { paddingTop: insets.top + spacing.sm }]}>
        <View style={styles.headerTop}>
          <Pressable testID="categories-back" onPress={returnToInventory} style={styles.iconBtn}>
            <Ionicons name="arrow-back" size={21} color={colors.onSurface} />
          </Pressable>
          <View style={{ flex: 1 }}>
            <Text style={styles.title}>Inventory Categories</Text>
            <Text style={styles.subtitle}>Create categories first, then keep all sizes/items inside them.</Text>
          </View>
          <Pressable testID="add-category-button" onPress={() => setShowAdd(v => !v)} style={styles.addBtn}>
            <Ionicons name="add" size={20} color={colors.onBrandPrimary} />
            <Text style={styles.addText}>Add</Text>
          </Pressable>
        </View>

        {showAdd ? (
          <View style={styles.addCard}>
            <Field
              label="Category name"
              testID="category-name-input"
              value={name}
              onChangeText={setName}
              placeholder="e.g. Interlocking Nail 10mm"
              autoCapitalize="words"
            />
            <PrimaryButton title="Save Category" testID="save-category-button" onPress={create} loading={add.isPending} />
          </View>
        ) : null}

        <View style={styles.search}>
          <Ionicons name="search" size={18} color={colors.muted} />
          <TextInput
            testID="category-search-input"
            value={search}
            onChangeText={setSearch}
            placeholder="Search categories..."
            placeholderTextColor={colors.muted}
            style={styles.searchInput}
          />
        </View>
        <View style={{ marginTop: spacing.sm }}>
          <SortMenu
            value={categorySort}
            onChange={setCategorySort}
            testID="category-sort"
            options={[
              { value: "name-asc", label: "Category — A to Z" },
              { value: "name-desc", label: "Category — Z to A" },
              { value: "count-desc", label: "Number of items — High to low" },
              { value: "count-asc", label: "Number of items — Low to high" },
            ]}
          />
        </View>
      </View>

      {q.isLoading ? (
        <View style={styles.center}><ActivityIndicator size="large" color={colors.brandPrimary} /></View>
      ) : q.isError ? (
        <View style={styles.center}><Text style={styles.emptyTitle}>Could not load categories.</Text></View>
      ) : (
        <FlatList initialNumToRender={8} maxToRenderPerBatch={6} updateCellsBatchingPeriod={50} windowSize={5} removeClippedSubviews={true}
          data={list}
          keyExtractor={x => x.id}
          contentContainerStyle={{ padding: spacing.lg, paddingBottom: insets.bottom + spacing.xl, flexGrow: 1 }}
          refreshControl={<RefreshControl refreshing={q.isRefetching} onRefresh={q.refetch} />}
          ListEmptyComponent={<View style={styles.empty}><Ionicons name="layers-outline" size={42} color={colors.muted} /><Text style={styles.emptyTitle}>No categories</Text><Text style={styles.emptySub}>Add a category such as Interlocking Nail 10mm, DCP Broad, or another implant group.</Text></View>}
          renderItem={({ item }) => {
            const actualCount = (inventoryQuery.data || []).filter((stock) =>
              String(stock.categoryId || "").trim() === String(item.id) ||
              String(stock.category || "").trim().toLocaleLowerCase() === item.name.trim().toLocaleLowerCase()
            ).length;
            return (
            <View style={styles.row}>
              <View style={styles.categoryIcon}><Ionicons name="layers" size={22} color={colors.brandPrimary} /></View>
              <View style={{ flex: 1 }}>
                <Text style={styles.itemName}>{item.name}</Text>
                <Text style={styles.meta}>{actualCount} {actualCount === 1 ? "item" : "items"}</Text>
              </View>
              <Pressable
                testID={`edit-category-${item.id}`}
                onPress={() => setEditCategory(item)}
                style={styles.openBtn}
              >
                <Ionicons name="create-outline" size={19} color={colors.brandPrimary} />
              </Pressable>
              <Pressable
                testID={`open-category-${item.id}`}
                onPress={() => router.dismissTo({ pathname: "/(tabs)/inventory", params: { categoryId: item.id, categoryName: item.name } } as any)}
                style={styles.openBtn}
              >
                <Ionicons name="chevron-forward" size={20} color={colors.brandPrimary} />
              </Pressable>
              <Pressable
                testID={`delete-category-${item.id}`}
                onPress={() => Alert.alert("Delete category?", `Delete "${item.name}"? The category must be empty first.`, [
                  { text: "Cancel", style: "cancel" },
                  { text: "Delete", style: "destructive", onPress: () => remove.mutate(item.id) },
                ])}
                style={styles.deleteBtn}
              >
                <Ionicons name="trash-outline" size={18} color={colors.error} />
              </Pressable>
            </View>
            );
          }}
        />
      )}
      <Modal visible={!!editCategory} transparent animationType="slide" onRequestClose={() => setEditCategory(null)}>
        <View style={styles.modalOverlay}>
          <View style={[styles.modalCard, { paddingBottom: insets.bottom + spacing.lg }]}>
            <View style={styles.modalHandle} />
            <Text style={styles.title}>Edit Category</Text>
            {editCategory ? (
              <>
                <Field label="Category name" value={editCategory.name} onChangeText={name => setEditCategory({...editCategory,name})} autoCapitalize="words" />
                <PrimaryButton title="Save Changes" onPress={() => {
                  if (!editCategory.name.trim()) { toast("Enter a category name.", "error"); return; }
                  update.mutate(editCategory);
                }} loading={update.isPending} />
                <Pressable style={styles.cancelBtn} onPress={() => setEditCategory(null)}>
                  <Text style={styles.cancelText}>Cancel</Text>
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const useStyles = makeStyles(colors => ({
  container: { flex: 1, backgroundColor: colors.surfaceSecondary },
  modalOverlay: { flex:1, backgroundColor:"rgba(0,0,0,0.5)", justifyContent:"flex-end" },
  modalCard: { backgroundColor:colors.surface, borderTopLeftRadius:radius.lg, borderTopRightRadius:radius.lg, padding:spacing.lg },
  modalHandle: { width:42, height:5, borderRadius:3, backgroundColor:colors.border, alignSelf:"center", marginBottom:spacing.lg },
  cancelBtn: { alignItems:"center", padding:spacing.md, marginTop:spacing.sm },
  cancelText: { fontFamily:fontFamily.semibold, color:colors.muted },
  header: { backgroundColor: colors.surface, paddingHorizontal: spacing.lg, paddingBottom: spacing.md, borderBottomWidth: 1, borderBottomColor: colors.border },
  headerTop: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  iconBtn: { width: 40, height: 40, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceSecondary },
  title: { fontFamily: fontFamily.bold, fontSize: fontSize.xxl, color: colors.onSurface },
  subtitle: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 2 },
  addBtn: { minHeight: 40, paddingHorizontal: spacing.md, borderRadius: radius.md, backgroundColor: colors.brandPrimary, flexDirection: "row", alignItems: "center", gap: spacing.xs },
  addText: { fontFamily: fontFamily.semibold, color: colors.onBrandPrimary },
  addCard: { marginTop: spacing.md, padding: spacing.md, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface },
  search: { marginTop: spacing.md, minHeight: 46, flexDirection: "row", alignItems: "center", gap: spacing.sm, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.md, backgroundColor: colors.surfaceSecondary },
  searchInput: { flex: 1, color: colors.onSurface, paddingVertical: spacing.sm },
  row: { flexDirection: "row", alignItems: "center", backgroundColor: colors.surface, borderRadius: radius.md, padding: spacing.md, marginBottom: spacing.sm, borderWidth: 1, borderColor: colors.border },
  categoryIcon: { width: 44, height: 44, borderRadius: 12, backgroundColor: colors.surfaceSecondary, alignItems: "center", justifyContent: "center", marginRight: spacing.md },
  itemName: { fontFamily: fontFamily.semibold, fontSize: fontSize.lg, color: colors.onSurface },
  meta: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, marginTop: 3 },
  openBtn: { width: 40, height: 40, borderRadius: radius.md, alignItems: "center", justifyContent: "center", backgroundColor: colors.brandTertiary },
  deleteBtn: { width: 40, height: 40, borderRadius: radius.md, alignItems: "center", justifyContent: "center", marginLeft: spacing.xs, backgroundColor: colors.surfaceSecondary },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.lg },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl },
  emptyTitle: { fontFamily: fontFamily.bold, fontSize: fontSize.lg, color: colors.onSurface, marginTop: spacing.md, textAlign: "center" },
  emptySub: { fontFamily: fontFamily.regular, fontSize: fontSize.sm, color: colors.muted, textAlign: "center", marginTop: spacing.xs, lineHeight: 20 },
}));
