import type { ReactNode } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { Button, Card, Text, ToneDisc } from '../lib/first-screen';
import type { ToneDiscTone } from '@tallyui/components';
import { AppText } from './app-text';

// Below this width the card uses phone padding to leave room for its content.
const PHONE_BREAKPOINT = 600;

type GateAction = { label: string; onPress(): void; testID?: string; disabled?: boolean };

export function GateScreen({ testID, tone, title, description, children, primary, secondary }: {
  testID: string; tone: ToneDiscTone; title: string; description?: ReactNode; children?: ReactNode;
  primary?: GateAction; secondary?: GateAction;
}) {
  const phone = useWindowDimensions().width < PHONE_BREAKPOINT;
  return <ScrollView testID={testID} dataSet={{ print: 'hide' }} className="flex-1 bg-background"
    contentContainerClassName="grow items-center justify-center p-4">
    <Card className={`w-full max-w-md ${phone ? 'p-4' : 'p-8'}`}>
      <View className="items-center gap-4">
        <ToneDisc tone={tone} />
        <AppText testID={`${testID}-title`} accessibilityRole="header" className="text-center text-xl font-semibold text-foreground">{title}</AppText>
        {description != null && <AppText testID={`${testID}-description`} className="text-center text-muted-foreground">{description}</AppText>}
        {children}
        {(primary || secondary) && <View className="w-full gap-2">
          {primary && <Button testID={primary.testID ?? `${testID}-primary`} className="min-h-11 w-full" disabled={primary.disabled} onPress={primary.onPress}>
            <Text>{primary.label}</Text>
          </Button>}
          {secondary && <Button testID={secondary.testID ?? `${testID}-secondary`} variant="outline" className="min-h-11 w-full" disabled={secondary.disabled} onPress={secondary.onPress}>
            <Text>{secondary.label}</Text>
          </Button>}
        </View>}
      </View>
    </Card>
  </ScrollView>;
}
