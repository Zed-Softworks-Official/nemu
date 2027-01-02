import { cn } from '@nemu/ui/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import type { LucideIcon } from 'lucide-react-native'
import { ActivityIndicator, Pressable, type PressableProps } from 'react-native'

import { Text } from '~/components/ui/text'
import { colors } from '~/constants/colors'

const buttonVariants = cva(
    'flex-row items-center justify-center gap-2 rounded-sm border border-transparent px-4',
    {
        variants: {
            variant: {
                default: 'bg-primary active:bg-primary/90',
                outline:
                    'border-border bg-transparent active:border-primary/40 active:bg-primary/5',
                secondary: 'bg-secondary active:opacity-90',
                ghost: 'bg-transparent active:bg-muted',
                destructive: 'bg-destructive/20 active:bg-destructive/30',
            },
            size: {
                default: 'h-11',
                sm: 'h-9 px-3',
                lg: 'h-12',
            },
        },
        defaultVariants: {
            variant: 'default',
            size: 'default',
        },
    }
)

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>
type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>['size']>

const LABEL_COLOR: Record<ButtonVariant, string> = {
    default: colors.primaryForeground,
    outline: colors.foreground,
    secondary: colors.secondaryForeground,
    ghost: colors.foreground,
    destructive: colors.destructive,
}

const HIT_SLOP: Record<ButtonSize, number> = { default: 2, sm: 6, lg: 0 }

type ButtonProps = Omit<PressableProps, 'children'> &
    VariantProps<typeof buttonVariants> & {
        title: string
        icon?: LucideIcon
        busy?: boolean
        className?: string
    }

export function Button({
    title,
    icon: Icon,
    busy = false,
    variant,
    size,
    className,
    disabled,
    accessibilityState,
    ...props
}: ButtonProps) {
    const color = LABEL_COLOR[variant ?? 'default']

    return (
        <Pressable
            accessibilityRole="button"
            accessibilityState={{
                ...accessibilityState,
                busy,
                disabled: Boolean(disabled),
            }}
            className={cn(
                buttonVariants({ variant, size }),
                disabled && 'opacity-50',
                className
            )}
            disabled={disabled}
            hitSlop={HIT_SLOP[size ?? 'default']}
            {...props}
        >
            {busy ? (
                <ActivityIndicator color={color} size="small" />
            ) : Icon ? (
                <Icon color={color} size={16} />
            ) : null}
            <Text className="text-center font-medium text-sm" style={{ color }}>
                {title}
            </Text>
        </Pressable>
    )
}
