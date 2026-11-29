import * as THREE from 'three';

/** 積み木棒人間の姿勢プリセット */
export type MannequinPose = 'stand' | 'sit' | 'walk' | 'wave' | 'point';

/** 頭の向きを回すピボットの Object3D 名 (エンジンが組み直さずに頭だけ回すときに探す) */
export const MANNEQUIN_HEAD_PIVOT_NAME = 'headPivot';

/** 積み木棒人間を生成するための設定 */
export interface MannequinSpec {
    /** 識別 ID */
    id: string;
    /** キャラクター名 */
    name: string;
    /** 身長 (cm) */
    heightCm: number;
    /** 頭身 (例: 6.5) */
    headRatio: number;
    /** キャラクターの識別カラー (hex) */
    color: string;
    /** 姿勢プリセット */
    pose: MannequinPose;
    /** 頭の左右向き (度) */
    headYaw: number;
    /** 頭の上下向き (度) */
    headPitch: number;
}

/**
 * キャラクターの身長・頭身・識別色から、円柱と球で構成した積み木棒人間の Group を生成する
 *
 * 足元がローカル Y=0、正面が -Z になるように組む。頭部メッシュには顔優先 AF 用の userData.isFace を付与する。
 *
 * @param spec 棒人間の寸法と色と姿勢
 * @returns 組み立てた Three.js の Group
 */
export function buildMannequinGroup(spec: MannequinSpec): THREE.Group {
    const group = new THREE.Group();
    group.name = `mannequin:${spec.id}`;
    group.userData = { previsObjectId: spec.id, previsKind: 'character', characterName: spec.name };

    const heightM = Math.max(spec.heightCm, 50) / 100;
    const headRatio = THREE.MathUtils.clamp(spec.headRatio, 3, 9);
    const headDiameter = heightM / headRatio;
    const headRadius = headDiameter * 0.5;

    const baseColor = new THREE.Color(spec.color || '#e2b857');
    const bodyMaterial = new THREE.MeshStandardMaterial({
        color: baseColor,
        roughness: 0.78,
        metalness: 0.02,
    });
    const accentColor = baseColor.clone().lerp(new THREE.Color('#ffffff'), 0.25);
    const headMaterial = new THREE.MeshStandardMaterial({
        color: accentColor,
        roughness: 0.72,
        metalness: 0.02,
    });
    const noseMaterial = new THREE.MeshStandardMaterial({
        color: baseColor.clone().multiplyScalar(0.55),
        roughness: 0.7,
        metalness: 0.0,
    });

    const isSitting = spec.pose === 'sit';
    const legLength = (heightM - headDiameter) * 0.50;
    const torsoLength = (heightM - headDiameter) * 0.44;
    const neckHeight = (heightM - headDiameter) * 0.06;
    // 座り姿勢では一般的な椅子座面 (約 0.43m) に腰と大腿が自然に乗る高さへ合わせる
    const hipY = isSitting === true ? legLength * 0.64 : legLength;
    // アニメキャラクターの着衣ボリューム・肩幅に合わせ、細すぎない胴体と四肢の太さにする
    const torsoRadius = headRadius * 1.12;
    const limbRadius = headRadius * 0.42;

    // 胴体 (横幅を少し広げて厚みを抑えた楕円柱で、アニメキャラの肩〜胴の体積感を再現する)
    const torso = new THREE.Mesh(
        new THREE.CylinderGeometry(torsoRadius * 0.98, torsoRadius * 0.88, torsoLength, 18),
        bodyMaterial,
    );
    torso.scale.set(1.16, 1.0, 0.76);
    torso.position.y = hipY + torsoLength * 0.5;
    torso.castShadow = true;
    torso.receiveShadow = true;
    group.add(torso);

    // 胴体上端の丸い肩ライン (首と両肩が浮いて見えないようにする)
    const chestCap = new THREE.Mesh(
        new THREE.SphereGeometry(torsoRadius * 0.98, 18, 12),
        bodyMaterial,
    );
    chestCap.scale.set(1.2, 0.46, 0.76);
    chestCap.position.y = hipY + torsoLength;
    chestCap.castShadow = true;
    chestCap.receiveShadow = true;
    group.add(chestCap);

    // 骨盤ジョイント (胴体と両脚を滑らかに繋ぐ)
    const pelvis = new THREE.Mesh(
        new THREE.SphereGeometry(torsoRadius * 0.9, 16, 12),
        bodyMaterial,
    );
    pelvis.scale.set(1.14, 0.64, 0.78);
    pelvis.position.y = hipY;
    pelvis.castShadow = true;
    pelvis.receiveShadow = true;
    group.add(pelvis);

    // 首の円柱 (胴体上面の内側から頭部中心へしっかり差し込んで浮きをなくす)
    const headCenterY = hipY + torsoLength + neckHeight + headRadius * 0.96;
    const neckBottomY = hipY + torsoLength - headRadius * 0.16;
    const neckSpan = headCenterY - neckBottomY;
    const neck = new THREE.Mesh(
        new THREE.CylinderGeometry(headRadius * 0.34, headRadius * 0.44, neckSpan, 14),
        bodyMaterial,
    );
    neck.position.y = neckBottomY + neckSpan * 0.5;
    neck.castShadow = true;
    neck.receiveShadow = true;
    group.add(neck);

    // 頭部ピボット (顔向きと視線制御・顔優先 AF の対象)
    const headPivot = new THREE.Group();
    // 頭の向きだけが変わるときは、組み直さずにこのピボットを回す
    headPivot.name = MANNEQUIN_HEAD_PIVOT_NAME;
    headPivot.position.y = headCenterY;
    headPivot.rotation.order = 'YXZ';
    headPivot.rotation.y = spec.headYaw * THREE.MathUtils.DEG2RAD;
    headPivot.rotation.x = spec.headPitch * THREE.MathUtils.DEG2RAD;

    // 髪ボリューム込みのアニメ頭身に近づけるため、わずかに縦長の卵型にする
    const head = new THREE.Mesh(new THREE.SphereGeometry(headRadius, 22, 18), headMaterial);
    head.scale.set(0.96, 1.06, 0.98);
    head.userData = { isFace: true, characterName: spec.name, previsObjectId: spec.id };
    head.castShadow = true;
    head.receiveShadow = true;
    headPivot.add(head);

    // 正面 (-Z) が一目で分かる鼻マーク
    const nose = new THREE.Mesh(new THREE.ConeGeometry(headRadius * 0.2, headRadius * 0.42, 10), noseMaterial);
    nose.rotation.x = -Math.PI / 2;
    nose.position.set(0, -headRadius * 0.05, -headRadius * 0.96);
    headPivot.add(nose);

    group.add(headPivot);

    // 両腕 (肩ジョイント球で胴体とシームレスに繋ぎ、肘折れにも対応する)
    const upperArmLen = torsoLength * 0.5;
    const forearmLen = torsoLength * 0.46;
    const shoulderY = hipY + torsoLength * 0.92;
    const shoulderX = torsoRadius * 1.18;
    const addArm = (side: -1 | 1, pitchDeg: number, rollDeg: number, elbowPitchDeg = 8) => {
        const pivot = new THREE.Group();
        pivot.position.set(side * shoulderX, shoulderY, 0);
        pivot.rotation.order = 'XYZ';
        pivot.rotation.x = pitchDeg * THREE.MathUtils.DEG2RAD;
        pivot.rotation.z = rollDeg * THREE.MathUtils.DEG2RAD;

        const shoulderJoint = new THREE.Mesh(new THREE.SphereGeometry(limbRadius * 0.95, 12, 10), bodyMaterial);
        shoulderJoint.castShadow = true;
        shoulderJoint.receiveShadow = true;
        pivot.add(shoulderJoint);

        const upperArm = new THREE.Mesh(new THREE.CylinderGeometry(limbRadius * 0.86, limbRadius * 0.78, upperArmLen, 12), bodyMaterial);
        upperArm.position.y = -upperArmLen * 0.5;
        upperArm.castShadow = true;
        upperArm.receiveShadow = true;
        pivot.add(upperArm);

        const elbowPivot = new THREE.Group();
        elbowPivot.position.y = -upperArmLen;
        elbowPivot.rotation.x = elbowPitchDeg * THREE.MathUtils.DEG2RAD;

        const elbowJoint = new THREE.Mesh(new THREE.SphereGeometry(limbRadius * 0.78, 10, 8), bodyMaterial);
        elbowJoint.castShadow = true;
        elbowJoint.receiveShadow = true;
        elbowPivot.add(elbowJoint);

        const forearm = new THREE.Mesh(new THREE.CylinderGeometry(limbRadius * 0.76, limbRadius * 0.66, forearmLen, 12), bodyMaterial);
        forearm.position.y = -forearmLen * 0.5;
        forearm.castShadow = true;
        forearm.receiveShadow = true;
        elbowPivot.add(forearm);

        pivot.add(elbowPivot);
        group.add(pivot);
    };

    if (spec.pose === 'wave') {
        addArm(-1, 8, -12, 12);
        addArm(1, 145, 22, 18);
    } else if (spec.pose === 'point') {
        addArm(-1, 6, -10, 10);
        addArm(1, 88, 6, 6);
    } else if (spec.pose === 'walk') {
        addArm(-1, 24, -8, 18);
        addArm(1, -24, 8, 14);
    } else if (spec.pose === 'sit') {
        // テーブルへ自然に手を伸ばせる座り姿勢の腕
        addArm(-1, 22, -10, 56);
        addArm(1, 22, 10, 56);
    } else {
        addArm(-1, 4, -10, 10);
        addArm(1, 4, 10, 10);
    }

    // 両脚
    const hipX = torsoRadius * 0.52;
    const addLeg = (side: -1 | 1, thighPitchDeg: number, kneeBendDeg: number) => {
        const upperLen = legLength * 0.52;
        const lowerLen = legLength * 0.48;
        const hipPivot = new THREE.Group();
        hipPivot.position.set(side * hipX, hipY, 0);
        hipPivot.rotation.x = thighPitchDeg * THREE.MathUtils.DEG2RAD;

        const thigh = new THREE.Mesh(new THREE.CylinderGeometry(limbRadius * 1.05, limbRadius * 0.9, upperLen, 12), bodyMaterial);
        thigh.position.y = -upperLen * 0.5;
        thigh.castShadow = true;
        thigh.receiveShadow = true;
        hipPivot.add(thigh);

        const kneePivot = new THREE.Group();
        kneePivot.position.y = -upperLen;
        kneePivot.rotation.x = kneeBendDeg * THREE.MathUtils.DEG2RAD;

        const kneeJoint = new THREE.Mesh(new THREE.SphereGeometry(limbRadius * 0.9, 10, 8), bodyMaterial);
        kneeJoint.castShadow = true;
        kneeJoint.receiveShadow = true;
        kneePivot.add(kneeJoint);

        const shin = new THREE.Mesh(new THREE.CylinderGeometry(limbRadius * 0.86, limbRadius * 0.72, lowerLen, 12), bodyMaterial);
        shin.position.y = -lowerLen * 0.5;
        shin.castShadow = true;
        shin.receiveShadow = true;
        kneePivot.add(shin);

        hipPivot.add(kneePivot);
        group.add(hipPivot);
    };

    if (spec.pose === 'sit') {
        addLeg(-1, 88, -88);
        addLeg(1, 88, -88);
    } else if (spec.pose === 'walk') {
        addLeg(-1, 26, -18);
        addLeg(1, -22, -10);
    } else {
        addLeg(-1, 0, 0);
        addLeg(1, 0, 0);
    }

    return group;
}

/**
 * マテリアルに紐づくテクスチャをすべて解放する
 *
 * @param material 解放対象のマテリアル
 */
function disposeMaterialTextures(material: THREE.Material): void {
    const record = material as unknown as Record<string, unknown>;
    for (const value of Object.values(record)) {
        if (value instanceof THREE.Texture) {
            value.dispose();
        }
    }
}

/**
 * Object3D ツリーが保持するジオメトリ・マテリアル・テクスチャを解放する
 *
 * キャッシュ元の GLB を共有しているクローンでは共有ジオメトリや共有マテリアルを誤破棄しないよう userData を確認する。
 *
 * @param group 解放対象のオブジェクト
 * @param includeShared キャッシュ元など共有資源も含めて完全に解放するか
 */
export function disposeObjectTree(group: THREE.Object3D, includeShared = false): void {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    group.traverse((node) => {
        if (node instanceof THREE.Mesh || node instanceof THREE.Line || node instanceof THREE.Points) {
            if (includeShared === true || node.userData?.isSharedGeometry !== true) {
                geometries.add(node.geometry);
            }
            if (includeShared === true || node.userData?.isSharedMaterial !== true) {
                if (Array.isArray(node.material)) {
                    for (const material of node.material) {
                        materials.add(material);
                    }
                } else if (node.material) {
                    materials.add(node.material);
                }
            }
        }
    });
    for (const geometry of geometries) {
        geometry.dispose();
    }
    for (const material of materials) {
        if (includeShared === true) {
            disposeMaterialTextures(material);
        }
        material.dispose();
    }
}
