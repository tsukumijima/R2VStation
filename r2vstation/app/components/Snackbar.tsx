import { Button } from '@heroui/react';
import { Icon } from '@iconify-icon/react';

import { useSnackbar } from '~/contexts/snackbar';

import styles from './Snackbar.module.scss';


export default function Snackbar() {
    const { snackbars } = useSnackbar();

    const renderSnackbar = (snackbar: (typeof snackbars)[number]) => (
        <div
            key={snackbar.id}
            aria-atomic="true"
            className={[
                styles['snackbar'],
                styles[`snackbar--${snackbar.level}`],
                snackbar.showing === true ? styles['snackbar--showing'] : '',
                snackbar.destroying === true ? styles['snackbar--destroying'] : '',
            ].join(' ')}
        >
            <div className={styles['snackbar__content']}>
                {/* level に応じたアイコンを表示する */}
                {snackbar.level === 'success' && (
                    <Icon icon="material-symbols:check-circle" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                {snackbar.level === 'warning' && (
                    <Icon icon="material-symbols:warning" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                {snackbar.level === 'error' && (
                    <Icon icon="material-symbols:error" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                {snackbar.level === 'info' && (
                    <Icon icon="material-symbols:info" width={24} height={24} className={styles['snackbar__icon']} noobserver />
                )}
                <div className={styles['snackbar__text']}>
                    {snackbar.text.split('\n').map((line, index) => (
                        <p key={index}>{line}</p>
                    ))}
                </div>
            </div>
            <div className={styles['snackbar__actions']}>
                {snackbar.actions.map(action => (
                    <Button
                        key={action.label}
                        className={styles['snackbar__action']}
                        variant="light"
                        size="sm"
                        startContent={<Icon icon={action.icon} width={18} height={18} noobserver />}
                        onPress={() => {
                            void (async () => {
                                await action.onPress();
                                await snackbar.hide();
                            })();
                        }}
                    >
                        {action.label}
                    </Button>
                ))}
                <Button
                    className={styles['snackbar__action']}
                    variant="light"
                    size="sm"
                    startContent={<Icon icon="material-symbols:close" width={18} height={18} noobserver />}
                    onPress={() => snackbar.hide()}
                >
                    閉じる
                </Button>
            </div>
        </div>
    );

    return (
        <div className={styles['snackbar-container']}>
            <div className={styles['snackbar-region']} aria-live="assertive">
                {snackbars.filter((snackbar) => snackbar.level === 'error').map(renderSnackbar)}
            </div>
            <div className={styles['snackbar-region']} aria-live="polite">
                {snackbars.filter((snackbar) => snackbar.level !== 'error').map(renderSnackbar)}
            </div>
        </div>
    );
}
