import { Pressable, StyleSheet, View } from 'react-native';
import { Avatar, colors, Icon, Tool } from './ui';

type Props = {
  settings: () => void;
  contacts: () => void;
  inbox: () => void;
  profileLabel?: string;
};
export function Rail({ settings, contacts, inbox, profileLabel = 'Your demo profile' }: Props) {
  return (
    <View id="chat-rail" style={styles.rail}>
      <View accessibilityLabel="CryptoChat" accessibilityRole="image" style={styles.logo}>
        <Icon name="chatbubble-ellipses" size={32} color="#98F1CC" />
      </View>
      <View style={styles.divider} />
      <Tool
        label="Show all chats"
        icon="chatbubbles"
        size={23}
        fill="#26524A"
        hover="#326259"
        color="#ADFFDD"
        onPress={inbox}
      />
      <Tool
        label="Contacts"
        icon="people-outline"
        size={24}
        hover="#26524A"
        color="#D7E9E4"
        onPress={contacts}
      />
      <View style={styles.spacer} />
      <Tool
        label="Open settings"
        icon="settings-outline"
        hover="#26524A"
        color="#D7E9E4"
        onPress={settings}
      />
      <Pressable
        accessibilityLabel={profileLabel}
        accessibilityRole="button"
        onPress={settings}
        style={styles.profile}
      >
        <Avatar index={profileLabel === 'Your demo profile' ? 8 : -1} size={36} />
      </Pressable>
    </View>
  );
}
const styles = StyleSheet.create({
  rail: {
    width: 76,
    backgroundColor: colors.rail,
    alignItems: 'center',
    paddingTop: 21,
    paddingBottom: 22,
    gap: 15,
  },
  logo: { height: 46, width: 46, alignItems: 'center', justifyContent: 'center' },
  divider: { height: 1, width: 34, backgroundColor: '#34504D', marginVertical: 6 },
  spacer: { flex: 1 },
  profile: { borderWidth: 2, borderColor: '#426660', borderRadius: 24, padding: 2 },
});
